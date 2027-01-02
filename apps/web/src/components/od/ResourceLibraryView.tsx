'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  BookOpen,
  Check,
  Code2,
  Copy,
  Database,
  FileCheck2,
  Film,
  Globe,
  Grid2x2,
  Image as ImageIcon,
  Layers,
  Lock,
  LockOpen,
  Package,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rss,
  Search,
  Shapes,
  ShieldAlert,
  SwatchBook,
  Trash2,
  Type,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import {
  buildIconPackSymbolUri,
  buildResourcesFontFaceCss,
  getResourceKindLabel,
  getResourceLicenseLabel,
  RESOURCE_LIBRARY_CATEGORY_TABS,
  summarizeResourceTechSpecs,
  type AudioTriggerTag,
  type DesignSystemCatalogItem,
  type ResourceLibraryCategoryTab,
  type ResourceLicenseType,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceFeedRecord,
  type WorkspaceResourceKind,
  type WorkspaceResourceRecord,
  type WorkspaceResourceSubscriptionRecord,
} from '@hidesign/shared';
import {
  buildHiDesignAssetsRuntimeJs,
  buildPrototypeSandboxCspMetaTag,
  compilePrototypeResourceMarkup,
  type PreInlinedResourceEntry,
} from '@hidesign/open-design-kit/preview-runtime';
import { copyTextToClipboard } from '../../lib/clipboard';
import { formatDesignSystemCompactLabel } from '../../lib/designSystemDisplay';
import { RawText, useI18n } from '../../lib/i18n';
import { InfoTip } from './InfoTip';
import { StudioSelect } from './StudioSelect';

export interface CreateOrUpdateResourcePayload {
  id?: string;
  projectId?: string | null;
  kind: WorkspaceResourceKind;
  name: string;
  slugHint?: string;
  dataUrl?: string;
  textContent?: string;
  mimeTypeHint?: string;
  darkVariantDataUrl?: string;
  posterDataUrl?: string;
  officialLocked?: boolean;
  licenseType?: ResourceLicenseType;
  licenseNote?: string;
  fontFamily?: string;
  fontWeight?: string;
  spriteConfig?: {
    frameWidth?: number;
    frameHeight?: number;
    fps?: number;
  };
  audioConfig?: {
    triggerTags?: AudioTriggerTag[];
    seamlessLoop?: boolean;
  };
}

export interface UpsertBrandKitPayload {
  id?: string;
  name: string;
  description?: string;
  designSystemSlug?: string | null;
  resourceUris: string[];
  isDefault?: boolean;
  officialLocked?: boolean;
}

export interface ResourceLibraryViewProps {
  resources: WorkspaceResourceRecord[];
  brandKits: WorkspaceBrandKitRecord[];
  feeds?: WorkspaceResourceFeedRecord[];
  subscriptions?: WorkspaceResourceSubscriptionRecord[];
  designSystems: DesignSystemCatalogItem[];
  tokensBySlug: Record<string, string>;
  brandFontCss?: string;
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  canWriteResources?: boolean;
  canManageOfficialLock?: boolean;
  canWriteProject?: boolean;
  initialSearch?: string;
  initialCategory?: string;
  syncRev?: number;
  onFiltersChange?: (filters: { resSearch: string; resCategory: string }) => void;
  onOpenDesignSystems?: () => void;
  onOpenExtractUrl?: () => void;
  onOpenImport?: () => void;
  onCreateResource: (input: CreateOrUpdateResourcePayload) => Promise<WorkspaceResourceRecord>;
  onUpdateResource: (
    resourceId: string,
    patch: Partial<CreateOrUpdateResourcePayload> & {
      deprecated?: boolean;
      promoteToWorkspace?: boolean;
      clearDarkVariant?: boolean;
    }
  ) => Promise<WorkspaceResourceRecord>;
  onDeleteResource: (resourceId: string) => Promise<void>;
  onUpsertBrandKit: (input: UpsertBrandKitPayload) => Promise<WorkspaceBrandKitRecord>;
  onDeleteBrandKit: (kitId: string) => Promise<void>;
  onFeedsOrSubscriptionsChanged?: () => Promise<void> | void;
  onUseBrandKit?: (kit: WorkspaceBrandKitRecord) => void;
  onEnsureDesignSystemTokens?: (slug: string) => void;
  onNotify?: (msg: string) => void;
}

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function readLocalFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取本地文件失败'));
    reader.readAsDataURL(file);
  });
}

export function inferResourceKindFromFileName(
  fileName: string,
  fallback: WorkspaceResourceKind = 'image'
): WorkspaceResourceKind {
  const lower = (fileName || '').trim().toLowerCase();
  if (/\.(woff2|woff|ttf|otf)$/.test(lower)) return 'font';
  if (/\.excalidrawlib$/.test(lower)) return 'stencil';
  if (/\.(mp3|wav|ogg)$/.test(lower)) return 'audio';
  if (/\.(mp4|webm)$/.test(lower)) return 'video-loop';
  if (/\.csv$/.test(lower)) return 'dataset';
  if (/\.svg$/.test(lower)) return fallback === 'icon-pack' ? 'icon-pack' : 'vector';
  if (/\.(png|jpe?g|webp|avif|gif)$/.test(lower)) {
    return fallback === 'spritesheet' ? 'spritesheet' : 'image';
  }
  if (/skill\.md$/i.test(lower)) return 'skill';
  if (/checklist/i.test(lower) && /\.md$/.test(lower)) return 'checklist';
  if (/\.md$/.test(lower)) {
    return fallback === 'skill' || fallback === 'checklist' ? fallback : 'glossary';
  }
  if (/\.html?$/.test(lower)) {
    return fallback === 'template' ? 'template' : 'component';
  }
  if (/\.json$/.test(lower)) {
    return fallback === 'motion' ? 'motion' : 'dataset';
  }
  return fallback;
}

const TEXT_AUTHORABLE_KINDS = new Set<WorkspaceResourceKind>([
  'vector',
  'icon-pack',
  'component',
  'motion',
  'dataset',
  'glossary',
  'stencil',
  'template',
  'skill',
  'checklist',
]);

const DEFAULT_TEXT_TEMPLATES: Partial<Record<WorkspaceResourceKind, string>> = {
  component: `<article class="hd-card" style="padding:16px;border-radius:var(--radius-md,10px);background:var(--surface,#ffffff);border:1px solid var(--border,rgba(0,0,0,0.1));color:var(--fg,#181715)">
  <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
    <div>
      <h3 data-slot="title" style="margin:0;font-size:15px;font-weight:600">桂花酒酿乌龙</h3>
      <p data-slot="subtitle" style="margin:4px 0 0;font-size:12px;color:var(--muted,#68665f)">现萃高山乌龙 · 少冰微糖</p>
    </div>
    <button type="button" data-slot="cta" onclick="this.textContent='已加入'" style="height:30px;padding:0 12px;border:none;border-radius:6px;background:var(--accent,#181715);color:var(--accent-on,#ffffff);font-size:12px;font-weight:500;cursor:pointer">选购</button>
  </div>
</article>`,
  'icon-pack': `<svg xmlns="http://www.w3.org/2000/svg">
  <symbol id="bag" viewBox="0 0 24 24"><path d="M6 7V6a6 6 0 0 1 12 0v1h3l-1 14H4L3 7h3zm2 0h8V6a4 4 0 0 0-8 0v1z" fill="none" stroke="currentColor" stroke-width="1.8"/></symbol>
  <symbol id="spark" viewBox="0 0 24 24"><path d="M12 3v18M3 12h18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></symbol>
</svg>`,
  dataset: JSON.stringify(
    [
      { sku: 'TEA-01', title: '栀子青提乌龙', price: 19, stock: true },
      { sku: 'TEA-02', title: '桂花酒酿拿铁', price: 22, stock: true },
    ],
    null,
    2
  ),
  glossary: `# 标准用词\n- 到店自提: Pickup in Store\n- 现萃茶底: Fresh Brewed Base\n\n# 禁用词\n- 购买 -> 点单\n- 便宜 -> 平价`,
  skill: `---\nstages: sketch, prototype\ndomain: mobile\n---\n- 顶部导航栏右侧预留 87×32px 胶囊安全避让区\n- 主要操作按钮最小点击热区不低于 44×44px`,
  checklist: `# 设计走查清单\n- [ ] 正文字号不小于 14px，正文与背景对比度达到 4.5:1\n- [ ] 所有空状态、加载态与报错态均具备明确操作引导`,
};

const DEFAULT_TEXT_TEMPLATE_SET = new Set(
  Object.values(DEFAULT_TEXT_TEMPLATES).filter((v): v is string => typeof v === 'string')
);

export function isDefaultResourceTextTemplate(textContent: string): boolean {
  const trimmed = textContent.trim();
  if (!trimmed) return true;
  return DEFAULT_TEXT_TEMPLATE_SET.has(textContent);
}

export function shouldReplaceResourceDraftWithDefaultTemplate(opts: {
  editing: boolean;
  dataUrl: string;
  fileNameLabel: string;
  textContent: string;
}): boolean {
  if (opts.editing) return false;
  if (opts.dataUrl) return false;
  if (opts.fileNameLabel) return false;
  return isDefaultResourceTextTemplate(opts.textContent);
}

function getLicenseBadgeStyle(lic: ResourceLicenseType): string {
  if (lic === 'internal-demo') {
    return 'border border-amber-300/80 bg-amber-50 text-amber-800';
  }
  if (lic === 'open-commercial') {
    return 'border border-emerald-200/80 bg-emerald-50 text-emerald-800';
  }
  return 'border border-black/[0.08] bg-[#f4f3ef] text-[#575652]';
}

/* ----------------------------------------------------------------------------
   Reusable Upload / Author Resource Modal (shared by /resources & ⌘⇧L Drawer)
   ---------------------------------------------------------------------------- */

export const ResourceUpsertModal: React.FC<{
  open: boolean;
  initialKind?: WorkspaceResourceKind;
  editingResource?: WorkspaceResourceRecord | null;
  projectId?: string | null;
  canManageOfficialLock?: boolean;
  onSubmit: (payload: CreateOrUpdateResourcePayload) => Promise<void>;
  onClose: () => void;
}> = ({
  open,
  initialKind = 'font',
  editingResource = null,
  projectId = null,
  canManageOfficialLock = false,
  onSubmit,
  onClose,
}) => {
  const { isEn, localizeNode } = useI18n();
  const [kind, setKind] = useState<WorkspaceResourceKind>(editingResource?.kind || initialKind);
  const [name, setName] = useState(editingResource?.name || '');
  const [licenseType, setLicenseType] = useState<ResourceLicenseType>(
    editingResource?.licenseType || 'enterprise-licensed'
  );
  const [officialLocked, setOfficialLocked] = useState(Boolean(editingResource?.officialLocked));
  const [dataUrl, setDataUrl] = useState<string>('');
  const [fileNameLabel, setFileNameLabel] = useState<string>('');
  const [darkVariantDataUrl, setDarkVariantDataUrl] = useState<string>('');
  const [darkFileNameLabel, setDarkFileNameLabel] = useState<string>('');
  const [textContent, setTextContent] = useState<string>('');
  const [frameWidth, setFrameWidth] = useState<string>('');
  const [frameHeight, setFrameHeight] = useState<string>('');
  const [fps, setFps] = useState<string>('10');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const darkFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const nextKind = editingResource?.kind || initialKind;
    setKind(nextKind);
    setName(editingResource?.name || '');
    setLicenseType(editingResource?.licenseType || 'enterprise-licensed');
    setOfficialLocked(Boolean(editingResource?.officialLocked));
    setDataUrl('');
    setFileNameLabel('');
    setDarkVariantDataUrl('');
    setDarkFileNameLabel('');
    setError(null);
    if (editingResource?.inlinePreviewText) {
      setTextContent(editingResource.inlinePreviewText);
    } else if (!editingResource && DEFAULT_TEXT_TEMPLATES[nextKind]) {
      setTextContent(DEFAULT_TEXT_TEMPLATES[nextKind] || '');
    } else {
      setTextContent('');
    }
    if (editingResource?.metaJson.kind === 'spritesheet') {
      setFrameWidth(String(editingResource.metaJson.frameWidth));
      setFrameHeight(String(editingResource.metaJson.frameHeight));
      setFps(String(editingResource.metaJson.fps));
    } else {
      setFrameWidth('');
      setFrameHeight('');
      setFps('10');
    }
  }, [open, initialKind, editingResource]);

  useEffect(() => {
    if (!open || !editingResource) return;
    if (!TEXT_AUTHORABLE_KINDS.has(editingResource.kind)) return;
    if (editingResource.inlinePreviewText) return;
    let cancelled = false;
    void fetch(`/api/resources/${encodeURIComponent(editingResource.id)}?content=1`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d && typeof d.textContent === 'string') {
          setTextContent(d.textContent);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, editingResource]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !submitting) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const handlePrimaryFile = async (file: File) => {
    setError(null);
    if (file.size > 25 * 1024 * 1024) {
      setError('单个资源文件不能超过 25 MB');
      return;
    }
    const inferred = editingResource ? editingResource.kind : inferResourceKindFromFileName(file.name, kind);
    if (!editingResource) setKind(inferred);
    if (!name.trim()) {
      setName(file.name.replace(/\.[a-z0-9]{1,14}$/i, '').trim() || file.name);
    }
    setFileNameLabel(`${file.name} (${formatBytesCompact(file.size)})`);
    if (
      TEXT_AUTHORABLE_KINDS.has(inferred) &&
      /\.(svg|html?|json|csv|md|markdown|excalidrawlib|txt)$/i.test(file.name)
    ) {
      const txt = await file.text();
      setTextContent(txt);
      setDataUrl('');
    } else {
      const url = await readLocalFileAsDataUrl(file);
      setDataUrl(url);
      setTextContent((prev) => (isDefaultResourceTextTemplate(prev) ? '' : prev));
    }
  };

  const handleDarkFile = async (file: File) => {
    setError(null);
    if (file.size > 25 * 1024 * 1024) {
      setError('单个资源文件不能超过 25 MB');
      return;
    }
    const url = await readLocalFileAsDataUrl(file);
    setDarkVariantDataUrl(url);
    setDarkFileNameLabel(`${file.name} (${formatBytesCompact(file.size)})`);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanName = name.trim();
    if (!cleanName) {
      setError('请填写资源名称');
      return;
    }
    if (!editingResource && !dataUrl && !textContent.trim()) {
      setError('请上传资源文件或填写资源内容');
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({
        ...(editingResource ? { id: editingResource.id } : {}),
        projectId,
        kind,
        name: cleanName,
        ...(dataUrl ? { dataUrl } : {}),
        ...(!dataUrl && textContent.trim() ? { textContent } : {}),
        ...(darkVariantDataUrl ? { darkVariantDataUrl } : {}),
        licenseType,
        officialLocked,
        ...(kind === 'spritesheet'
          ? {
              spriteConfig: {
                ...(Number(frameWidth) > 0 ? { frameWidth: Number(frameWidth) } : {}),
                ...(Number(frameHeight) > 0 ? { frameHeight: Number(frameHeight) } : {}),
                ...(Number(fps) > 0 ? { fps: Number(fps) } : {}),
              },
            }
          : {}),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存设计资源失败');
    } finally {
      setSubmitting(false);
    }
  };

  const ALL_UPLOADABLE_KINDS: WorkspaceResourceKind[] = [
    'font',
    'vector',
    'icon-pack',
    'image',
    'spritesheet',
    'component',
    'motion',
    'audio',
    'video-loop',
    'dataset',
    'glossary',
    'stencil',
    'template',
    'skill',
    'checklist',
  ];

  return localizeNode(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-hidesign-resource-upsert-modal="true"
        className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-[12px] border border-black/[0.08] bg-white shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-black/[0.07] px-5 py-3.5">
          <div className="flex items-center gap-1.5">
            <h3 className="text-[14px] font-semibold text-[#181715]">
              {editingResource ? '更新设计资源' : projectId ? '添加项目临时素材' : '添加空间设计资源'}
            </h3>
            <InfoTip
              size="xs"
              align="start"
              label="设计资源入库说明"
              content={
                projectId
                  ? '仅当前项目可见，可随时转入空间共享库。'
                  : '自动按内容去重，支持中文字体 (≤25 MB)、亮/暗色 Logo、组件、数据集与线框模具。'
              }
            />
          </div>
          <button
            type="button"
            onClick={onClose}
            className="grid h-7 w-7 place-items-center rounded-[6px] text-[#68665f] hover:bg-black/[0.05] hover:text-[#181715]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="thin-scroll flex-1 space-y-3.5 overflow-y-auto p-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium text-[#575652]">资源类别</span>
              <StudioSelect
                size="md"
                disabled={Boolean(editingResource)}
                value={kind}
                onChange={(e) => {
                  const next = e.target.value as WorkspaceResourceKind;
                  setKind(next);
                  if (
                    shouldReplaceResourceDraftWithDefaultTemplate({
                      editing: Boolean(editingResource),
                      dataUrl,
                      fileNameLabel,
                      textContent,
                    })
                  ) {
                    setTextContent(DEFAULT_TEXT_TEMPLATES[next] || '');
                  }
                }}
                className="h-8 rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 text-[12px]"
              >
                {ALL_UPLOADABLE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {getResourceKindLabel(k, isEn ? 'en' : 'zh')}
                  </option>
                ))}
              </StudioSelect>
            </label>

            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium text-[#575652]">资源名称</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：茶叙可变黑体 / 品牌主 Logo"
                maxLength={80}
                className="h-8 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 text-[12px] text-[#181715] outline-none focus:border-black/[0.28] focus:bg-white"
              />
            </label>
          </div>

          <div>
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void handlePrimaryFile(f);
              }}
            />
            <div
              onDragOver={(e) => {
                e.preventDefault();
              }}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files?.[0];
                if (f) void handlePrimaryFile(f);
              }}
              onClick={() => fileInputRef.current?.click()}
              className="flex cursor-pointer flex-col items-center justify-center rounded-[8px] border border-dashed border-black/[0.14] bg-[#faf9f6] px-4 py-4 text-center transition hover:border-black/[0.28] hover:bg-white"
            >
              <Upload className="mb-1.5 h-4 w-4 text-[#575652]" />
              <div className="text-[12px] font-medium text-[#181715]">
                {fileNameLabel ? <RawText>{fileNameLabel}</RawText> : '点击选择或拖入本地文件（最大 25 MB）'}
              </div>
              <div className="mt-0.5 text-[11px] text-[#8a8880]">
                支持 .woff2/.ttf/.otf · .svg · .png/.webp · .mp3/.wav · .mp4 · .csv/.json · .excalidrawlib · .md
              </div>
            </div>
          </div>

          {kind === 'vector' && (
            <div className="rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[11.5px] font-medium text-[#181715]">深色背景配对版（可选）</div>
                  <div className="text-[11px] text-[#68665f]">
                    深色主题下自动切换为浅色反白 Logo
                  </div>
                </div>
                <input
                  ref={darkFileInputRef}
                  type="file"
                  accept=".svg,image/*"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleDarkFile(f);
                  }}
                />
                <button
                  type="button"
                  onClick={() => darkFileInputRef.current?.click()}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.12] bg-white px-2.5 text-[11.5px] font-medium text-[#181715] hover:border-black/[0.28]"
                >
                  <Upload className="h-3 w-3" />
                  <span>{darkFileNameLabel ? '重新选择' : '上传暗底版'}</span>
                </button>
              </div>
              {darkFileNameLabel && (
                <div className="mt-1.5 font-mono text-[10.5px] text-[#575652]">
                  <RawText>{darkFileNameLabel}</RawText>
                </div>
              )}
            </div>
          )}

          {kind === 'spritesheet' && (
            <div className="grid grid-cols-3 gap-2.5 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3">
              <label className="block space-y-1">
                <span className="text-[11px] text-[#575652]">单帧宽 (px)</span>
                <input
                  type="number"
                  min={4}
                  value={frameWidth}
                  onChange={(e) => setFrameWidth(e.target.value)}
                  placeholder="自动推断"
                  className="h-7 w-full rounded-[6px] border border-black/[0.1] bg-white px-2 font-mono text-[11.5px] outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] text-[#575652]">单帧高 (px)</span>
                <input
                  type="number"
                  min={4}
                  value={frameHeight}
                  onChange={(e) => setFrameHeight(e.target.value)}
                  placeholder="自动推断"
                  className="h-7 w-full rounded-[6px] border border-black/[0.1] bg-white px-2 font-mono text-[11.5px] outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] text-[#575652]">帧率 (FPS)</span>
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={fps}
                  onChange={(e) => setFps(e.target.value)}
                  className="h-7 w-full rounded-[6px] border border-black/[0.1] bg-white px-2 font-mono text-[11.5px] outline-none"
                />
              </label>
            </div>
          )}

          {TEXT_AUTHORABLE_KINDS.has(kind) && (
            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium text-[#575652]">
                源码 / 结构化内容（可直接编辑）
              </span>
              <textarea
                value={textContent}
                onChange={(e) => setTextContent(e.target.value)}
                rows={6}
                spellCheck={false}
                placeholder="粘贴 SVG、HTML 组件、JSON/CSV 数据或 Markdown 规则..."
                className="w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] p-2.5 font-mono text-[11.5px] leading-relaxed text-[#181715] outline-none focus:border-black/[0.28] focus:bg-white"
              />
            </label>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium text-[#575652]">商用授权状态</span>
              <StudioSelect
                size="md"
                value={licenseType}
                onChange={(e) => setLicenseType(e.target.value as ResourceLicenseType)}
                className="h-8 rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 text-[12px]"
              >
                <option value="open-commercial">开源 / 免费可商用</option>
                <option value="enterprise-licensed">企业已获授权</option>
                <option value="internal-demo">仅限内部原型演示</option>
              </StudioSelect>
            </label>

            {canManageOfficialLock && !projectId && (
              <label className="flex items-center gap-2 pt-5 text-[12px] text-[#181715]">
                <input
                  type="checkbox"
                  checked={officialLocked}
                  onChange={(e) => setOfficialLocked(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[#181715]"
                />
                <span>设为官方锁定（仅管理员可改删）</span>
              </label>
            )}
          </div>

          {error && (
            <div className="rounded-[7px] border border-red-200 bg-red-50 px-3 py-2 text-[11.5px] text-red-700">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-black/[0.07] pt-3">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-8 items-center justify-center rounded-[7px] border border-black/[0.12] bg-white px-3.5 text-[12px] font-medium text-[#3d3c37] hover:bg-[#faf9f6]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex h-8 items-center justify-center rounded-[7px] border border-transparent bg-[#181715] px-4 text-[12px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-50"
            >
              {submitting ? '保存中...' : editingResource ? '保存更新' : '确认入库'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

/* ----------------------------------------------------------------------------
   Brand Kit Create / Edit Modal
   ---------------------------------------------------------------------------- */

const BrandKitUpsertModal: React.FC<{
  open: boolean;
  editingKit: WorkspaceBrandKitRecord | null;
  resources: WorkspaceResourceRecord[];
  designSystems: DesignSystemCatalogItem[];
  canManageOfficialLock?: boolean;
  onSubmit: (payload: UpsertBrandKitPayload) => Promise<void>;
  onClose: () => void;
}> = ({
  open,
  editingKit,
  resources,
  designSystems,
  canManageOfficialLock = false,
  onSubmit,
  onClose,
}) => {
  const { isEn, locale, localizeNode } = useI18n();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [designSystemSlug, setDesignSystemSlug] = useState<string>('claude');
  const [selectedUris, setSelectedUris] = useState<Set<string>>(new Set());
  const [isDefault, setIsDefault] = useState(false);
  const [officialLocked, setOfficialLocked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(editingKit?.name || '');
    setDescription(editingKit?.description || '');
    setDesignSystemSlug(editingKit?.designSystemSlug || 'claude');
    setSelectedUris(new Set(editingKit?.resourceUris || []));
    setIsDefault(Boolean(editingKit?.isDefault));
    setOfficialLocked(Boolean(editingKit?.officialLocked));
    setError(null);
  }, [open, editingKit]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !submitting) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const activeResources = resources.filter((r) => !r.deprecated && !r.projectId);

  const toggleUri = (uri: string) => {
    setSelectedUris((prev) => {
      const next = new Set(prev);
      if (next.has(uri)) next.delete(uri);
      else next.add(uri);
      return next;
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('请填写品牌套装名称');
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({
        ...(editingKit ? { id: editingKit.id } : {}),
        name: name.trim(),
        description: description.trim(),
        designSystemSlug: designSystemSlug || null,
        resourceUris: Array.from(selectedUris),
        isDefault,
        officialLocked,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存品牌套装失败');
    } finally {
      setSubmitting(false);
    }
  };

  return localizeNode(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-hidesign-brand-kit-modal="true"
        className="flex max-h-[86vh] w-full max-w-lg flex-col overflow-hidden rounded-[12px] border border-black/[0.08] bg-white shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-black/[0.07] px-5 py-3.5">
          <h3 className="text-[14px] font-semibold text-[#181715]">
            {editingKit ? '编辑品牌套装' : '新建品牌套装'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="grid h-7 w-7 place-items-center rounded-[6px] text-[#68665f] hover:bg-black/[0.05]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="thin-scroll flex-1 space-y-3.5 overflow-y-auto p-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium text-[#575652]">套装名称</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：喜茶 2026 春季品牌套装"
                maxLength={64}
                className="h-8 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 text-[12px] text-[#181715] outline-none focus:border-black/[0.28] focus:bg-white"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium text-[#575652]">绑定视觉设计规范</span>
              <StudioSelect
                size="md"
                value={designSystemSlug}
                onChange={(e) => setDesignSystemSlug(e.target.value)}
                className="h-8 rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 text-[12px]"
              >
                {designSystems.map((ds) => (
                  <option key={ds.slug} value={ds.slug}>
                    {formatDesignSystemCompactLabel(ds.slug, [ds], locale)}
                  </option>
                ))}
              </StudioSelect>
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-[11.5px] font-medium text-[#575652]">适用说明（可选）</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="简述该品牌套装适用的业务线或渠道..."
              maxLength={140}
              className="h-8 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 text-[12px] text-[#181715] outline-none focus:border-black/[0.28] focus:bg-white"
            />
          </label>

          <div>
            <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-[#575652]">
              <span>包含的空间资源 ({selectedUris.size})</span>
            </div>
            <div className="thin-scroll max-h-48 space-y-1 overflow-y-auto rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-2">
              {activeResources.length === 0 ? (
                <div className="py-4 text-center text-[11.5px] text-[#8a8880]">
                  空间内暂无可用资源，请先上传字体、Logo 或数据集
                </div>
              ) : (
                activeResources.map((r) => (
                  <label
                    key={r.id}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-[12px] hover:bg-black/[0.04]"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={selectedUris.has(r.uri)}
                        onChange={() => toggleUri(r.uri)}
                        className="h-3.5 w-3.5 rounded accent-[#181715]"
                      />
                      <span className="truncate font-medium text-[#181715]">
                        <RawText>{r.name}</RawText>
                      </span>
                    </span>
                    <span className="shrink-0 rounded bg-white px-1.5 py-0.5 text-[10px] text-[#68665f]">
                      {getResourceKindLabel(r.kind, isEn ? 'en' : 'zh')}
                    </span>
                  </label>
                ))
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-[12px] text-[#181715]">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={isDefault}
                onChange={(e) => setIsDefault(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-[#181715]"
              />
              <span>设为空间默认套装</span>
            </label>
            {canManageOfficialLock && (
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={officialLocked}
                  onChange={(e) => setOfficialLocked(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[#181715]"
                />
                <span>官方锁定</span>
              </label>
            )}
          </div>

          {error && (
            <div className="rounded-[7px] border border-red-200 bg-red-50 px-3 py-2 text-[11.5px] text-red-700">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-black/[0.07] pt-3">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-8 items-center justify-center rounded-[7px] border border-black/[0.12] bg-white px-3.5 text-[12px] font-medium text-[#3d3c37]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex h-8 items-center justify-center rounded-[7px] border border-transparent bg-[#181715] px-4 text-[12px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-50"
            >
              {submitting ? '保存中...' : '保存套装'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

/* ----------------------------------------------------------------------------
   Interactive Specimen Cards (All 9 Categories)
   ---------------------------------------------------------------------------- */

const FONT_SPECIMEN_DEFAULT_EN = 'Crafted typography shapes brand voice · 0123456789';
const FONT_SPECIMEN_DEFAULT_ZH = '春江潮水连海平，海上明月共潮生 · Aa 0123';

const FontSpecimenBody: React.FC<{ res: WorkspaceResourceRecord }> = ({ res }) => {
  const { isEn, localizeNode, t } = useI18n();
  const meta = res.metaJson.kind === 'font' ? res.metaJson : null;
  const [sampleText, setSampleText] = useState(
    isEn ? FONT_SPECIMEN_DEFAULT_EN : FONT_SPECIMEN_DEFAULT_ZH
  );
  const sampleCustomizedRef = useRef(false);
  useEffect(() => {
    if (!sampleCustomizedRef.current) {
      setSampleText(isEn ? FONT_SPECIMEN_DEFAULT_EN : FONT_SPECIMEN_DEFAULT_ZH);
    }
  }, [isEn]);
  const [fontSize, setFontSize] = useState(22);
  const [weightVal, setWeightVal] = useState(400);
  const family = meta?.fontFamily || res.name;

  return localizeNode(
    <div className="flex flex-col gap-2 border-b border-black/[0.06] bg-[#faf9f6] p-3">
      <input
        value={sampleText}
        onChange={(e) => {
          sampleCustomizedRef.current = true;
          setSampleText(e.target.value);
        }}
        aria-label={t('字体试排样张文字')}
        data-i18n-raw="true"
        style={{
          fontFamily: `"${family}", sans-serif`,
          fontSize: `${fontSize}px`,
          fontWeight: weightVal,
        }}
        className="w-full bg-transparent leading-snug text-[#181715] outline-none"
      />
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[10.5px] text-[#68665f]">
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1">
            <span>字号</span>
            <input
              type="range"
              min={14}
              max={34}
              value={fontSize}
              onChange={(e) => setFontSize(Number(e.target.value))}
              className="h-1 w-14 accent-[#181715]"
            />
          </label>
          <label className="flex items-center gap-1">
            <span>字重</span>
            <input
              type="range"
              min={200}
              max={800}
              step={100}
              value={weightVal}
              onChange={(e) => setWeightVal(Number(e.target.value))}
              className="h-1 w-14 accent-[#181715]"
            />
            <span className="font-mono">{weightVal}</span>
          </label>
        </div>
        <div className="flex items-center gap-1">
          {meta && meta.cjkCharCount > 0 && (
            <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#3d3c37]">
              {isEn ? `${meta.cjkCharCount} CJK` : `汉字 ${meta.cjkCharCount}`}
            </span>
          )}
          {meta?.isVariable && (
            <span className="rounded bg-white px-1.5 py-0.5 text-[10px] text-[#3d3c37]">
              可变轴
            </span>
          )}
        </div>
      </div>
    </div>
  );
};

const VectorOrIconPackSpecimenBody: React.FC<{
  res: WorkspaceResourceRecord;
  canWrite: boolean;
  onPairDarkVariant: (file: File) => void;
  onCopyUri: (uri: string) => void;
}> = ({ res, canWrite, onPairDarkVariant, onCopyUri }) => {
  const { localizeNode } = useI18n();
  const [bgMode, setBgMode] = useState<'light' | 'dark' | 'grid'>('grid');
  const darkInputRef = useRef<HTMLInputElement>(null);

  const lightUrl = `/api/resources/blob/${res.sha256}`;
  const darkUrl = res.darkVariantSha256
    ? `/api/resources/blob/${res.darkVariantSha256}`
    : lightUrl;
  const displayUrl = bgMode === 'dark' ? darkUrl : lightUrl;

  if (res.kind === 'icon-pack' && res.metaJson.kind === 'icon-pack') {
    const entries = Object.entries(res.metaJson.icons || {}).slice(0, 12);
    return localizeNode(
      <div className="border-b border-black/[0.06] bg-[#faf9f6] p-3">
        <div className="grid grid-cols-6 gap-1.5">
          {entries.map(([iconName, svg]) => {
            const iconUri = buildIconPackSymbolUri(res.slug, iconName);
            return (
              <button
                key={iconName}
                type="button"
                title={`点击复制 ${iconUri}`}
                onClick={() => onCopyUri(iconUri)}
                className="flex h-9 flex-col items-center justify-center rounded-[6px] border border-black/[0.07] bg-white p-1.5 text-[#181715] transition hover:border-black/[0.25]"
              >
                <span
                  aria-hidden="true"
                  className="grid h-4 w-4 place-items-center [&>svg]:h-4 [&>svg]:w-4"
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              </button>
            );
          })}
        </div>
        <div className="mt-2 flex items-center justify-between text-[10.5px] text-[#68665f]">
          <span>点击单枚图标直接复制 res://icon 路径</span>
          <span className="font-mono">{res.metaJson.iconCount} icons</span>
        </div>
      </div>
    );
  }

  return localizeNode(
    <div className="relative border-b border-black/[0.06]">
      <div
        data-studio-dark-zone="true"
        className={`flex h-32 items-center justify-center p-4 transition-colors ${
          bgMode === 'grid' ? 'od-asset-transparency-grid' : ''
        }`}
        style={
          bgMode === 'dark'
            ? { backgroundColor: '#161513', color: '#f5f4f0' }
            : bgMode === 'light'
              ? { backgroundColor: '#faf9f5', color: '#181715' }
              : undefined
        }
      >
        <img
          src={displayUrl}
          alt={res.name}
          data-i18n-raw="true"
          className="max-h-20 max-w-full object-contain"
        />
      </div>

      <div className="flex items-center justify-between gap-1.5 bg-[#faf9f6] px-2.5 py-1.5 text-[10.5px]">
        <div className="inline-flex h-6 items-center gap-0.5 rounded-[5px] bg-[#f4f3ef] p-[2px]">
          {(
            [
              { id: 'grid', label: '棋盘' },
              { id: 'light', label: '浅底' },
              { id: 'dark', label: '暗底' },
            ] as const
          ).map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setBgMode(m.id)}
              className={`inline-flex h-full items-center rounded-[3px] px-1.5 text-[10px] transition ${
                bgMode === m.id
                  ? 'bg-white font-medium text-[#181715]'
                  : 'text-[#68665f] hover:text-[#181715]'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>

        {res.darkVariantSha256 ? (
          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800">
            亮/暗双版已配对
          </span>
        ) : (
          canWrite && (
            <>
              <input
                ref={darkInputRef}
                type="file"
                accept=".svg,image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) onPairDarkVariant(f);
                }}
              />
              <button
                type="button"
                onClick={() => darkInputRef.current?.click()}
                className="inline-flex h-6 items-center rounded-[5px] border border-black/[0.1] bg-white px-2 text-[10px] font-medium text-[#181715] hover:border-black/[0.28]"
              >
                配对暗底版
              </button>
            </>
          )
        )}
      </div>
    </div>
  );
};

const SpritesheetOrImageSpecimenBody: React.FC<{ res: WorkspaceResourceRecord }> = ({ res }) => {
  const { localizeNode } = useI18n();
  const blobUrl = `/api/resources/blob/${res.sha256}`;
  const spriteMeta = res.metaJson.kind === 'spritesheet' ? res.metaJson : null;
  const [playing, setPlaying] = useState(true);
  const [frameIdx, setFrameIdx] = useState(0);

  useEffect(() => {
    if (!spriteMeta || !playing || spriteMeta.frameCount <= 1) return;
    const intervalMs = Math.max(30, Math.round(1000 / Math.max(1, spriteMeta.fps || 10)));
    const timer = window.setInterval(() => {
      setFrameIdx((prev) => (prev + 1) % Math.max(1, spriteMeta.frameCount));
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [spriteMeta, playing]);

  if (!spriteMeta) {
    return (
      <div className="od-asset-transparency-grid flex h-32 items-center justify-center border-b border-black/[0.06] p-3">
        <img
          src={blobUrl}
          alt={res.name}
          data-i18n-raw="true"
          className="max-h-24 max-w-full rounded-[4px] object-contain"
        />
      </div>
    );
  }

  const cols = Math.max(1, spriteMeta.columns || 1);
  const col = frameIdx % cols;
  const row = Math.floor(frameIdx / cols);
  const scale = spriteMeta.frameHeight <= 48 ? 2 : 1;

  return localizeNode(
    <div className="border-b border-black/[0.06]">
      <div className="od-asset-transparency-grid flex h-28 items-center justify-center p-3">
        <div
          aria-label={res.name}
          style={{
            width: `${spriteMeta.frameWidth}px`,
            height: `${spriteMeta.frameHeight}px`,
            backgroundImage: `url("${blobUrl}")`,
            backgroundPosition: `-${col * spriteMeta.frameWidth}px -${row * spriteMeta.frameHeight}px`,
            backgroundRepeat: 'no-repeat',
            imageRendering: 'pixelated',
            transform: `scale(${scale})`,
            transformOrigin: 'center',
          }}
        />
      </div>
      <div className="flex items-center justify-between bg-[#faf9f6] px-2.5 py-1.5 text-[10.5px] text-[#68665f]">
        <button
          type="button"
          onClick={() => setPlaying((p) => !p)}
          className="inline-flex h-6 items-center gap-1 rounded-[5px] border border-black/[0.1] bg-white px-2 text-[10px] font-medium text-[#181715]"
        >
          {playing ? <Pause className="h-2.5 w-2.5" /> : <Play className="h-2.5 w-2.5" />}
          <span>{playing ? '暂停序列帧' : '播放序列帧'}</span>
        </button>
        <span className="font-mono">
          F{frameIdx + 1}/{spriteMeta.frameCount} · {spriteMeta.fps}fps
        </span>
      </div>
    </div>
  );
};

const ComponentOrMotionSpecimenBody: React.FC<{
  res: WorkspaceResourceRecord;
  designSystems: DesignSystemCatalogItem[];
  tokensBySlug: Record<string, string>;
  brandFontCss?: string;
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  onEnsureDesignSystemTokens?: (slug: string) => void;
}> = ({
  res,
  designSystems,
  tokensBySlug,
  brandFontCss = '',
  resourceInlineMap,
  onEnsureDesignSystemTokens,
}) => {
  const { locale, localizeNode } = useI18n();
  const [previewDsSlug, setPreviewDsSlug] = useState<string>('claude');
  const [rawText, setRawText] = useState<string>(res.inlinePreviewText || '');
  const [motionPlaying, setMotionPlaying] = useState(true);
  const motionCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (res.inlinePreviewText) {
      setRawText(res.inlinePreviewText);
      return;
    }
    let cancelled = false;
    void fetch(`/api/resources/${encodeURIComponent(res.id)}?content=1`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d && typeof d.textContent === 'string') {
          setRawText(d.textContent);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [res.id, res.sha256, res.inlinePreviewText]);

  useEffect(() => {
    if (res.kind !== 'motion' || res.metaJson.kind !== 'motion') return;
    const canvas = motionCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let layerCount = res.metaJson.layerCount || 3;
    const durMs = Math.max(400, (res.metaJson.durationSec || 2) * 1000);
    if (rawText && rawText.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(rawText) as { layers?: unknown[] };
        if (Array.isArray(parsed.layers) && parsed.layers.length > 0) {
          layerCount = Math.min(6, parsed.layers.length);
        }
      } catch {
        // fallback to meta layerCount
      }
    }

    const w = canvas.width || 160;
    const h = canvas.height || 88;
    const drawAt = (progress: number) => {
      ctx.clearRect(0, 0, w, h);
      const cx = w / 2;
      const cy = h / 2;
      const baseR = Math.min(w, h) * 0.34;
      const stroke =
        (typeof window !== 'undefined' &&
          getComputedStyle(canvas).color) ||
        '#181715';
      for (let i = 0; i < Math.max(1, layerCount); i += 1) {
        const phase = (progress + i * 0.18) % 1;
        const rad = Math.max(3, baseR * (0.38 + 0.62 * Math.sin(phase * Math.PI)));
        ctx.save();
        ctx.globalAlpha = 0.22 + 0.68 * (1 - phase * 0.45);
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    };

    drawAt(0.35);
    if (!motionPlaying) return;
    let rafId = 0;
    let t0 = 0;
    const tick = (ts: number) => {
      if (!t0) t0 = ts;
      drawAt(((ts - t0) % durMs) / durMs);
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [res.kind, res.metaJson, rawText, motionPlaying]);

  useEffect(() => {
    if (previewDsSlug && !tokensBySlug[previewDsSlug]) {
      onEnsureDesignSystemTokens?.(previewDsSlug);
    }
  }, [previewDsSlug, tokensBySlug, onEnsureDesignSystemTokens]);

  if (res.kind === 'motion' && res.metaJson.kind === 'motion') {
    return localizeNode(
      <div className="border-b border-black/[0.06]">
        <div className="flex h-28 items-center justify-center bg-[#faf9f6] p-3 text-[#181715]">
          <canvas
            ref={motionCanvasRef}
            width={160}
            height={88}
            aria-label={res.name}
            className="h-20 w-36"
          />
        </div>
        <div className="flex items-center justify-between bg-[#faf9f6] px-2.5 py-1.5 text-[10.5px] text-[#68665f]">
          <button
            type="button"
            onClick={() => setMotionPlaying((p) => !p)}
            className="inline-flex h-6 items-center gap-1 rounded-[5px] border border-black/[0.1] bg-white px-2 text-[10px] font-medium text-[#181715]"
          >
            {motionPlaying ? <Pause className="h-2.5 w-2.5" /> : <Play className="h-2.5 w-2.5" />}
            <span>{motionPlaying ? '暂停动效' : '播放动效'}</span>
          </button>
          <span className="font-mono">
            {res.metaJson.motionFormat.toUpperCase()} · {res.metaJson.durationSec}s · {res.metaJson.fps}fps
          </span>
        </div>
      </div>
    );
  }

  const dsTokens = tokensBySlug[previewDsSlug] || '';
  const safeFontCss = brandFontCss.replace(/<\/(style)/gi, '<\\/$1');
  const safeDsTokens = dsTokens.replace(/<\/(style)/gi, '<\\/$1');
  const compiledBody = compilePrototypeResourceMarkup(rawText || '', {
    renderProfile: 'live',
    resourceInlineMap,
  });
  const cspMeta = buildPrototypeSandboxCspMetaTag({ allowExternalAssets: false });
  const assetsBridgeJs = buildHiDesignAssetsRuntimeJs({
    renderProfile: 'live',
    resourceInlineMap,
  });
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8">${cspMeta}<style>
${safeFontCss}
${safeDsTokens}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;padding:12px;background:var(--bg,#faf9f6);color:var(--fg,#181715);font-family:var(--font-body,system-ui,-apple-system,sans-serif);display:flex;align-items:center;justify-content:center;min-height:112px}
</style><script>${assetsBridgeJs}</script></head><body>${compiledBody}</body></html>`;

  return localizeNode(
    <div className="border-b border-black/[0.06]">
      <div className="flex items-center justify-between gap-2 border-b border-black/[0.05] bg-[#faf9f6] px-2.5 py-1.5">
        <span className="text-[10.5px] text-[#68665f]">实时换肤预览</span>
        <StudioSelect
          size="bare"
          value={previewDsSlug}
          onChange={(e) => setPreviewDsSlug(e.target.value)}
          aria-label="切换组件预览设计规范"
          className="h-6 rounded-[5px] border border-black/[0.1] bg-white px-2 text-[10.5px] font-medium text-[#181715]"
        >
          {designSystems.slice(0, 24).map((ds) => (
            <option key={ds.slug} value={ds.slug}>
              {formatDesignSystemCompactLabel(ds.slug, [ds], locale)}
            </option>
          ))}
        </StudioSelect>
      </div>
      <iframe
        title={res.name}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        className="block h-28 w-full border-0 bg-[#faf9f6]"
      />
    </div>
  );
};

const AudioOrVideoSpecimenBody: React.FC<{ res: WorkspaceResourceRecord }> = ({ res }) => {
  const { localizeNode } = useI18n();
  const blobUrl = `/api/resources/blob/${res.sha256}`;
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  if (res.kind === 'video-loop') {
    return (
      <div className="relative flex h-32 items-center justify-center overflow-hidden border-b border-black/[0.06] bg-[#141413]">
        <video
          ref={videoRef}
          src={blobUrl}
          poster={res.posterDataUrl}
          muted
          loop
          playsInline
          onMouseEnter={(e) => void e.currentTarget.play().catch(() => undefined)}
          onMouseLeave={(e) => e.currentTarget.pause()}
          className="h-full w-full object-cover"
        />
      </div>
    );
  }

  const peaks =
    res.metaJson.kind === 'audio' && res.metaJson.waveformPeaks.length > 0
      ? res.metaJson.waveformPeaks
      : Array.from({ length: 24 }, (_, i) => 0.25 + ((i * 7) % 10) * 0.06);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    if (playing) {
      el.pause();
      setPlaying(false);
    } else {
      void el
        .play()
        .then(() => setPlaying(true))
        .catch(() => setPlaying(false));
    }
  };

  return localizeNode(
    <div className="flex h-32 flex-col justify-between border-b border-black/[0.06] bg-[#faf9f6] p-3">
      <audio
        ref={audioRef}
        src={blobUrl}
        preload="none"
        onEnded={() => setPlaying(false)}
      />
      <div className="flex h-16 items-end gap-[3px] px-1">
        {peaks.slice(0, 32).map((pk, idx) => (
          <span
            key={idx}
            style={{ height: `${Math.max(14, Math.round(pk * 100))}%` }}
            className={`flex-1 rounded-full transition-colors ${
              playing ? 'bg-[#181715]' : 'bg-black/[0.22]'
            }`}
          />
        ))}
      </div>
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={togglePlay}
          className="inline-flex h-6 items-center gap-1 rounded-[5px] border border-black/[0.1] bg-white px-2 text-[10.5px] font-medium text-[#181715]"
        >
          {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
          <span>{playing ? '停止试听' : '试听音效'}</span>
        </button>
        {res.metaJson.kind === 'audio' && (
          <span className="font-mono text-[10.5px] text-[#68665f]">
            {res.metaJson.durationSec}s
          </span>
        )}
      </div>
    </div>
  );
};

const StructuredMetaSpecimenBody: React.FC<{ res: WorkspaceResourceRecord }> = ({ res }) => {
  const { localizeNode } = useI18n();
  const m = res.metaJson;

  if (m.kind === 'dataset') {
    return localizeNode(
      <div className="flex min-h-[112px] flex-col justify-between border-b border-black/[0.06] bg-[#faf9f6] p-3 text-[11px]">
        <div className="flex flex-wrap gap-1">
          {m.columns.slice(0, 6).map((col) => (
            <span
              key={col.name}
              className="rounded border border-black/[0.07] bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#3d3c37]"
            >
              <RawText>{col.name}</RawText>
              <span className="text-[#8a8880]">:{col.type}</span>
            </span>
          ))}
        </div>
        <div className="mt-2 font-mono text-[10.5px] text-[#68665f]">
          {m.rowCount} 条记录 · {m.sourceFormat.toUpperCase()}
        </div>
      </div>
    );
  }

  if (m.kind === 'glossary') {
    return localizeNode(
      <div className="flex min-h-[112px] flex-col justify-between border-b border-black/[0.06] bg-[#faf9f6] p-3 text-[11px]">
        <div className="flex flex-wrap gap-1">
          {m.preferredTerms.slice(0, 3).map((pt) => (
            <span
              key={pt.term}
              className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-800"
            >
              <RawText>{pt.term}</RawText>
            </span>
          ))}
          {m.forbiddenTerms.slice(0, 3).map((ft) => (
            <span
              key={ft.forbidden}
              className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-800"
            >
              {ft.replacement ? (
                <RawText>{`${ft.forbidden} → ${ft.replacement}`}</RawText>
              ) : (
                <span className="line-through">
                  <RawText>{ft.forbidden}</RawText>
                </span>
              )}
            </span>
          ))}
        </div>
        <div className="mt-2 text-[10.5px] text-[#68665f]">
          标准词 {m.preferredTerms.length} · 禁用替换 {m.forbiddenTerms.length}
        </div>
      </div>
    );
  }

  if (m.kind === 'stencil' || m.kind === 'template') {
    return localizeNode(
      <div className="flex min-h-[112px] flex-col items-center justify-center gap-1.5 border-b border-black/[0.06] bg-[#faf9f6] p-3 text-center">
        <Grid2x2 className="h-5 w-5 text-[#575652]" />
        <div className="text-[11.5px] font-medium text-[#181715]">
          {m.kind === 'stencil'
            ? `${m.itemCount} 组 Excalidraw 线框模具`
            : `${m.screenCount} 屏页面模板`}
        </div>
      </div>
    );
  }

  if (m.kind === 'skill' || m.kind === 'checklist') {
    return localizeNode(
      <div className="flex min-h-[112px] flex-col justify-between border-b border-black/[0.06] bg-[#faf9f6] p-3 text-[11px]">
        <div className="line-clamp-3 font-mono text-[10.5px] leading-relaxed text-[#3d3c37]">
          <RawText>{res.inlinePreviewText || res.name}</RawText>
        </div>
        <div className="mt-2 flex items-center justify-between text-[10px] text-[#68665f]">
          <span>
            {m.kind === 'skill'
              ? `生效阶段：${m.effectiveStages.join(' / ')}`
              : `${m.checkItems.length} 条走查规则`}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-[112px] items-center justify-center border-b border-black/[0.06] bg-[#faf9f6] p-3">
      <Package className="h-5 w-5 text-[#68665f]" />
    </div>
  );
};

/* ----------------------------------------------------------------------------
   Main /resources Page View
   ---------------------------------------------------------------------------- */

export const ResourceLibraryView: React.FC<ResourceLibraryViewProps> = ({
  resources,
  brandKits,
  feeds = [],
  subscriptions = [],
  designSystems,
  tokensBySlug,
  brandFontCss = '',
  resourceInlineMap,
  canWriteResources = true,
  canManageOfficialLock = false,
  canWriteProject = true,
  initialSearch = '',
  initialCategory = 'all',
  syncRev = 0,
  onFiltersChange,
  onOpenDesignSystems,
  onOpenExtractUrl,
  onOpenImport,
  onCreateResource,
  onUpdateResource,
  onDeleteResource,
  onUpsertBrandKit,
  onDeleteBrandKit,
  onFeedsOrSubscriptionsChanged,
  onUseBrandKit,
  onEnsureDesignSystemTokens,
  onNotify,
}) => {
  const { locale, isEn, localizeNode } = useI18n();
  const [search, setSearch] = useState(initialSearch);
  const [activeTab, setActiveTab] = useState<ResourceLibraryCategoryTab>(() => {
    const found = RESOURCE_LIBRARY_CATEGORY_TABS.find((t) => t.id === initialCategory);
    return found ? found.id : 'all';
  });
  const [showDeprecated, setShowDeprecated] = useState(false);
  const [upsertModalOpen, setUpsertModalOpen] = useState(false);
  const [upsertDefaultKind, setUpsertDefaultKind] = useState<WorkspaceResourceKind>('font');
  const [editingResource, setEditingResource] = useState<WorkspaceResourceRecord | null>(null);
  const [kitModalOpen, setKitModalOpen] = useState(false);
  const [editingKit, setEditingKit] = useState<WorkspaceBrandKitRecord | null>(null);
  const [feedsModalOpen, setFeedsModalOpen] = useState(false);
  const [copiedUri, setCopiedUri] = useState<string | null>(null);
  const prevSyncRevRef = useRef(syncRev);

  useEffect(() => {
    if (prevSyncRevRef.current === syncRev) return;
    prevSyncRevRef.current = syncRev;
    setSearch(initialSearch);
    const found = RESOURCE_LIBRARY_CATEGORY_TABS.find((t) => t.id === initialCategory);
    setActiveTab(found ? found.id : 'all');
  }, [syncRev, initialSearch, initialCategory]);

  useEffect(() => {
    onFiltersChange?.({ resSearch: search, resCategory: activeTab });
  }, [search, activeTab, onFiltersChange]);

  const workspaceSharedResources = useMemo(
    () => resources.filter((r) => !r.projectId),
    [resources]
  );

  const fontSpecimenCss = useMemo(
    () =>
      buildResourcesFontFaceCss(
        workspaceSharedResources.filter((r) => r.kind === 'font'),
        (font) => `/api/resources/blob/${font.sha256}`
      ),
    [workspaceSharedResources]
  );

  const filteredResources = useMemo(() => {
    const tabMeta = RESOURCE_LIBRARY_CATEGORY_TABS.find((t) => t.id === activeTab);
    const allowedKinds =
      tabMeta && tabMeta.kinds.length > 0 ? new Set(tabMeta.kinds) : null;
    const q = search.trim().toLowerCase();

    return workspaceSharedResources.filter((r) => {
      if (!showDeprecated && r.deprecated) return false;
      if (allowedKinds && !allowedKinds.has(r.kind)) return false;
      if (!q) return true;
      const hay = `${r.name} ${r.slug} ${r.uri} ${summarizeResourceTechSpecs(r, locale)}`.toLowerCase();
      return hay.includes(q);
    });
  }, [workspaceSharedResources, activeTab, showDeprecated, search, locale]);

  const handleCopyUri = useCallback(
    (uri: string) => {
      void copyTextToClipboard(uri);
      setCopiedUri(uri);
      onNotify?.(isEn ? `Copied ${uri}` : `已复制资源路径 ${uri}`);
      window.setTimeout(() => {
        setCopiedUri((prev) => (prev === uri ? null : prev));
      }, 1600);
    },
    [isEn, onNotify]
  );

  const handleOpenCreateForTab = () => {
    const tabMeta = RESOURCE_LIBRARY_CATEGORY_TABS.find((t) => t.id === activeTab);
    const defaultKind =
      tabMeta && tabMeta.kinds.length > 0 && tabMeta.kinds[0] !== 'design-system'
        ? tabMeta.kinds[0]!
        : 'font';
    setEditingResource(null);
    setUpsertDefaultKind(defaultKind);
    setUpsertModalOpen(true);
  };

  return localizeNode(
    <div data-hidesign-resource-library-view="true" className="mx-auto max-w-6xl px-5 py-7 sm:px-8">
      {fontSpecimenCss && <style dangerouslySetInnerHTML={{ __html: fontSpecimenCss }} />}

      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-black/[0.06] pb-5">
        <div className="flex items-center gap-2">
          <h1 className="studio-title text-[22px] text-[#181715]">统一设计资源库</h1>
          <span className="font-mono text-[12px] text-[#8e8c84]">
            {workspaceSharedResources.length}
          </span>
          <InfoTip
            align="start"
            label="设计资源库说明"
            content="管理品牌套装、中文字体、亮/暗色 Logo、SVG 图标集、交互组件、音视频序列帧、数据集与线框模具。"
          />
        </div>

        {(Boolean(onOpenDesignSystems) ||
          canWriteResources ||
          feeds.length + subscriptions.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {onOpenDesignSystems && (
              <button
                type="button"
                data-hidesign-jump-design-systems="true"
                onClick={onOpenDesignSystems}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
              >
                <SwatchBook className="h-3.5 w-3.5 text-[#575652]" />
                <span>设计规范库</span>
              </button>
            )}

            {canWriteResources && onOpenExtractUrl && (
              <button
                type="button"
                data-hidesign-resources-extract-url="true"
                onClick={onOpenExtractUrl}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
              >
                <Globe className="h-3.5 w-3.5 text-[#575652]" />
                <span>网址提炼</span>
              </button>
            )}

            {canWriteResources && onOpenImport && (
              <button
                type="button"
                data-hidesign-resources-import="true"
                onClick={onOpenImport}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
              >
                <Upload className="h-3.5 w-3.5 text-[#575652]" />
                <span>导入</span>
              </button>
            )}

            {(canWriteResources || feeds.length + subscriptions.length > 0) && (
              <button
                type="button"
                data-hidesign-open-brand-kit-feeds="true"
                onClick={() => setFeedsModalOpen(true)}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
              >
                <Rss className="h-3.5 w-3.5 text-[#575652]" />
                <span>分发与订阅</span>
                {feeds.length + subscriptions.length > 0 && (
                  <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 font-mono text-[10.5px] text-[#575652]">
                    {feeds.length + subscriptions.length}
                  </span>
                )}
              </button>
            )}

            {canWriteResources && (
              <>
                <button
                  type="button"
                  data-hidesign-create-brand-kit="true"
                  onClick={() => {
                    setEditingKit(null);
                    setKitModalOpen(true);
                  }}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
                >
                  <Layers className="h-3.5 w-3.5 text-[#575652]" />
                  <span>新建品牌套装</span>
                </button>

                <button
                  type="button"
                  data-hidesign-open-upload-resource="true"
                  onClick={handleOpenCreateForTab}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[7px] border border-transparent bg-[#181715] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>添加设计资源</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Top Brand Kits Showcase */}
      {brandKits.length > 0 && (
        <section className="mt-6" aria-label="品牌套装">
          <div className="mb-2.5 flex items-center justify-between">
            <span className="text-[12px] font-semibold text-[#181715]">
              品牌套装 ({brandKits.length})
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {brandKits.map((kit) => (
              <div
                key={kit.id}
                data-brand-kit-card={kit.slug}
                className="flex flex-col justify-between rounded-[10px] border border-black/[0.08] bg-white p-3.5 transition hover:border-black/[0.2]"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13px] font-semibold text-[#181715]">
                      <RawText>{kit.name}</RawText>
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {kit.officialLocked && (
                        <span
                          title="官方锁定套装"
                          className="rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] font-medium text-[#575652]"
                        >
                          官方
                        </span>
                      )}
                      {kit.isDefault && (
                        <span className="rounded bg-[#181715] px-1.5 py-0.5 text-[10px] font-medium text-white">
                          默认
                        </span>
                      )}
                    </div>
                  </div>
                  {kit.description && (
                    <p className="mt-1 line-clamp-2 text-[11.5px] text-[#68665f]">
                      <RawText>{kit.description}</RawText>
                    </p>
                  )}
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[#575652]">
                    {kit.designSystemSlug && (
                      <span className="rounded bg-[#f4f3ef] px-2 py-0.5 font-medium">
                        规范：<RawText>{formatDesignSystemCompactLabel(kit.designSystemSlug, designSystems, locale)}</RawText>
                      </span>
                    )}
                    <span className="rounded bg-[#f4f3ef] px-2 py-0.5 font-mono">
                      {kit.resourceUris.length} 项绑定资产
                    </span>
                  </div>
                </div>

                <div className="mt-3 flex items-center gap-1.5 border-t border-black/[0.06] pt-2.5">
                  {canWriteProject && onUseBrandKit && (
                    <button
                      type="button"
                      onClick={() => onUseBrandKit(kit)}
                      className="inline-flex h-7 flex-1 items-center justify-center rounded-[6px] border border-transparent bg-[#181715] px-2.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29]"
                    >
                      选用开题
                    </button>
                  )}
                  {canWriteResources && (!kit.officialLocked || canManageOfficialLock) && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingKit(kit);
                          setKitModalOpen(true);
                        }}
                        className="inline-flex h-7 items-center justify-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2.5 text-[11.5px] text-[#3d3c37] hover:border-black/[0.26]"
                      >
                        <Pencil className="h-3 w-3" /> 编辑
                      </button>
                      <button
                        type="button"
                        onClick={() => void onDeleteBrandKit(kit.id)}
                        title="删除品牌套装"
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-black/[0.1] bg-white text-[#8a8880] hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Search + Category Filter Controls */}
      <div className="mt-6 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="relative max-w-md min-w-[240px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#8e8d87]" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索字体族名、res:// 路径、组件、数据集字段或术语..."
              className="h-8 w-full rounded-[7px] border border-black/[0.09] bg-[#faf9f6] pr-3 pl-8 text-[12px] text-[#141413] outline-none focus:border-black/[0.28] focus:bg-white"
            />
          </div>

          <label className="flex items-center gap-1.5 text-[11.5px] text-[#68665f]">
            <input
              type="checkbox"
              checked={showDeprecated}
              onChange={(e) => setShowDeprecated(e.target.checked)}
              className="h-3.5 w-3.5 rounded accent-[#181715]"
            />
            <span>显示已废弃资源</span>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {RESOURCE_LIBRARY_CATEGORY_TABS.filter((tab) => tab.id !== 'brand-kits').map((tab) => {
            const count =
              tab.kinds.length === 0
                ? workspaceSharedResources.filter((r) => showDeprecated || !r.deprecated).length
                : workspaceSharedResources.filter(
                    (r) =>
                      (showDeprecated || !r.deprecated) &&
                      (tab.kinds as readonly string[]).includes(r.kind)
                  ).length;
            return (
              <button
                key={tab.id}
                type="button"
                data-resource-tab={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex h-7 items-center gap-1 rounded-[6px] px-2.5 text-[11.5px] transition ${
                  activeTab === tab.id
                    ? 'bg-[#141413] font-medium text-white'
                    : 'text-[#666560] hover:bg-black/[0.04] hover:text-[#141413]'
                }`}
              >
                <span>{isEn ? tab.enLabel : tab.zhLabel}</span>
                <span className="font-mono text-[10.5px] opacity-75">({count})</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Resource Specimen Grid */}
      {filteredResources.length === 0 ? (
        <div className="mt-8 rounded-[10px] border border-dashed border-black/[0.12] bg-[#faf9f6] px-6 py-12 text-center">
          <Package className="mx-auto mb-2 h-6 w-6 text-[#8a8880]" />
          <div className="text-[13px] font-medium text-[#181715]">
            {search || activeTab !== 'all' ? '未找到匹配的设计资源' : '空间资源库尚无条目'}
          </div>
          <p className="mt-1 text-[12px] text-[#68665f]">
            上传字体、亮/暗色 Logo、SVG 图标集、交互组件、数据集或线框模具，供项目生成与画布编辑直接调用。
          </p>
          {canWriteResources && (
            <button
              type="button"
              onClick={handleOpenCreateForTab}
              className="mt-3.5 inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#181715] px-3.5 text-[12px] font-medium text-white hover:bg-[#2e2c29]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>添加首项设计资源</span>
            </button>
          )}
        </div>
      ) : (
        <div className="mt-6 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
          {filteredResources.map((res) => {
            const refCount = res.projectRefCount || 0;
            const lockedForActor = res.officialLocked && !canManageOfficialLock;
            return (
              <div
                key={res.id}
                data-resource-card={res.uri}
                className={`flex flex-col justify-between overflow-hidden rounded-[10px] border bg-white transition ${
                  res.deprecated
                    ? 'border-dashed border-black/[0.12] opacity-70'
                    : 'border-black/[0.08] hover:border-black/[0.2]'
                }`}
              >
                <div>
                  {res.kind === 'font' ? (
                    <FontSpecimenBody res={res} />
                  ) : res.kind === 'vector' || res.kind === 'icon-pack' ? (
                    <VectorOrIconPackSpecimenBody
                      res={res}
                      canWrite={canWriteResources && !lockedForActor}
                      onCopyUri={handleCopyUri}
                      onPairDarkVariant={(file) => {
                        void readLocalFileAsDataUrl(file).then((url) =>
                          onUpdateResource(res.id, { darkVariantDataUrl: url })
                        );
                      }}
                    />
                  ) : res.kind === 'image' || res.kind === 'spritesheet' ? (
                    <SpritesheetOrImageSpecimenBody res={res} />
                  ) : res.kind === 'component' || res.kind === 'motion' ? (
                    <ComponentOrMotionSpecimenBody
                      res={res}
                      designSystems={designSystems}
                      tokensBySlug={tokensBySlug}
                      brandFontCss={brandFontCss}
                      resourceInlineMap={resourceInlineMap}
                      onEnsureDesignSystemTokens={onEnsureDesignSystemTokens}
                    />
                  ) : res.kind === 'audio' || res.kind === 'video-loop' ? (
                    <AudioOrVideoSpecimenBody res={res} />
                  ) : (
                    <StructuredMetaSpecimenBody res={res} />
                  )}

                  <div className="p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-semibold text-[#181715]">
                            <RawText>{res.name}</RawText>
                          </span>
                          {res.officialLocked && (
                            <Lock
                              className="h-3 w-3 shrink-0 text-[#575652]"
                              aria-label="官方锁定"
                            />
                          )}
                          {res.deprecated && (
                            <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] text-[#68665f]">
                              已废弃
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10.5px] text-[#8a8880]">
                          <RawText>{res.uri}</RawText>
                        </div>
                      </div>
                      <span className="shrink-0 rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] font-medium text-[#575652]">
                        {getResourceKindLabel(res.kind, locale)}
                      </span>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10.5px]">
                      <span className={`rounded px-1.5 py-0.5 text-[10px] ${getLicenseBadgeStyle(res.licenseType)}`}>
                        {getResourceLicenseLabel(res.licenseType, locale)}
                      </span>
                      <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 font-mono text-[10px] text-[#575652]">
                        {formatBytesCompact(res.byteSize)} · v{res.version}
                      </span>
                      {refCount > 0 && (
                        <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] text-[#3d3c37]">
                          {isEn ? `Used by ${refCount}` : `${refCount} 个项目引用`}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Card Actions Footer */}
                <div className="flex items-center gap-1.5 border-t border-black/[0.06] px-3 py-2">
                  <button
                    type="button"
                    onClick={() => handleCopyUri(res.uri)}
                    className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2 text-[11px] font-medium text-[#181715] hover:border-black/[0.26]"
                  >
                    {copiedUri === res.uri ? (
                      <Check className="h-3 w-3 text-emerald-700" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>{copiedUri === res.uri ? '已复制' : '复制 URI'}</span>
                  </button>

                  {canWriteResources && !lockedForActor && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingResource(res);
                          setUpsertModalOpen(true);
                        }}
                        title="更新资源版本"
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-black/[0.1] bg-white text-[#575652] hover:border-black/[0.26] hover:text-[#181715]"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>

                      {canManageOfficialLock && (
                        <button
                          type="button"
                          onClick={() =>
                            void onUpdateResource(res.id, {
                              officialLocked: !res.officialLocked,
                            })
                          }
                          title={res.officialLocked ? '解除官方锁定' : '设为官方锁定'}
                          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-black/[0.1] bg-white text-[#575652] hover:border-black/[0.26] hover:text-[#181715]"
                        >
                          {res.officialLocked ? (
                            <LockOpen className="h-3 w-3" />
                          ) : (
                            <Lock className="h-3 w-3" />
                          )}
                        </button>
                      )}

                      {(refCount > 0 || res.deprecated) && (
                        <button
                          type="button"
                          onClick={() =>
                            void onUpdateResource(res.id, { deprecated: !res.deprecated })
                          }
                          title={
                            res.deprecated
                              ? '恢复启用'
                              : '已被项目引用，标记废弃可隐藏但保持既有页面不裂图'
                          }
                          className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2 text-[11px] text-[#575652] hover:border-black/[0.26] hover:text-[#181715]"
                        >
                          <Archive className="h-3 w-3" />
                          <span>{res.deprecated ? '恢复' : '废弃'}</span>
                        </button>
                      )}

                      {refCount === 0 && (
                        <button
                          type="button"
                          onClick={() => void onDeleteResource(res.id)}
                          title="删除设计资源"
                          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-black/[0.1] bg-white text-[#8a8880] hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <ResourceUpsertModal
        open={upsertModalOpen}
        initialKind={upsertDefaultKind}
        editingResource={editingResource}
        canManageOfficialLock={canManageOfficialLock}
        onClose={() => {
          setUpsertModalOpen(false);
          setEditingResource(null);
        }}
        onSubmit={async (payload) => {
          if (payload.id) {
            await onUpdateResource(payload.id, payload);
          } else {
            await onCreateResource(payload);
          }
        }}
      />

      <BrandKitUpsertModal
        open={kitModalOpen}
        editingKit={editingKit}
        resources={workspaceSharedResources}
        designSystems={designSystems}
        canManageOfficialLock={canManageOfficialLock}
        onClose={() => {
          setKitModalOpen(false);
          setEditingKit(null);
        }}
        onSubmit={async (payload) => {
          await onUpsertBrandKit(payload);
        }}
      />

      <BrandKitFeedsAndSubscriptionsModal
        open={feedsModalOpen}
        brandKits={brandKits}
        feeds={feeds}
        subscriptions={subscriptions}
        canWriteResources={canWriteResources}
        canManageOfficialLock={canManageOfficialLock}
        onChanged={async () => {
          await onFeedsOrSubscriptionsChanged?.();
        }}
        onNotify={onNotify}
        onClose={() => setFeedsModalOpen(false)}
      />
    </div>
  );
};

const BrandKitFeedsAndSubscriptionsModal: React.FC<{
  open: boolean;
  brandKits: WorkspaceBrandKitRecord[];
  feeds: WorkspaceResourceFeedRecord[];
  subscriptions: WorkspaceResourceSubscriptionRecord[];
  canWriteResources?: boolean;
  canManageOfficialLock: boolean;
  onChanged: () => Promise<void>;
  onNotify?: (msg: string) => void;
  onClose: () => void;
}> = ({
  open,
  brandKits,
  feeds,
  subscriptions,
  canWriteResources = true,
  canManageOfficialLock,
  onChanged,
  onNotify,
  onClose,
}) => {
  const { isEn, t, localizeNode } = useI18n();
  const [tab, setTab] = useState<'subscribe' | 'publish'>('subscribe');
  const [subUrl, setSubUrl] = useState('');
  const [subName, setSubName] = useState('');
  const [feedKitId, setFeedKitId] = useState(brandKits[0]?.id || '');
  const [feedSlug, setFeedSlug] = useState('');
  const [feedVisibility, setFeedVisibility] = useState<'authenticated' | 'public'>('authenticated');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!feedKitId && brandKits[0]?.id) {
      setFeedKitId(brandKits[0].id);
      setFeedSlug(brandKits[0].slug);
    }
  }, [brandKits, feedKitId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, onClose]);

  if (!open) return null;

  const copyVal = (k: string, v: string) => {
    void copyTextToClipboard(v);
    setCopiedKey(k);
    window.setTimeout(() => setCopiedKey((prev) => (prev === k ? null : prev)), 1500);
  };

  const handleSubscribe = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subUrl.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/resources/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: subUrl.trim(),
          name: subName.trim() || undefined,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        brandKit?: WorkspaceBrandKitRecord;
        channel?: string;
        error?: string;
      };
      if (!res.ok) {
        setError(json.error || '订阅品牌套装失败');
        return;
      }
      setSubUrl('');
      setSubName('');
      await onChanged();
      onNotify?.(
        isEn
          ? `Subscribed to Brand Kit "${json.brandKit?.name || 'Brand Kit'}"`
          : `已订阅品牌套装「${json.brandKit?.name || '品牌套装'}」`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '订阅品牌套装失败');
    } finally {
      setBusy(false);
    }
  };

  const handleResync = async (subscriptionId?: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/resources/subscriptions', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscriptionId }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(json.error || '同步品牌套装失败');
        return;
      }
      await onChanged();
      onNotify?.('已完成品牌套装增量同步');
    } catch (err) {
      setError(err instanceof Error ? err.message : '同步品牌套装失败');
    } finally {
      setBusy(false);
    }
  };

  const handleUnsubscribe = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/resources/subscriptions?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setError(json.error || '取消订阅失败');
        return;
      }
      await onChanged();
      onNotify?.('已取消品牌套装订阅');
    } finally {
      setBusy(false);
    }
  };

  const handlePublishFeed = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!feedKitId || !feedSlug.trim() || busy) return;
    setBusy(true);
    setError(null);
    const selectedKit = brandKits.find((k) => k.id === feedKitId);
    try {
      const res = await fetch('/api/resources/feeds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          brandKitId: feedKitId,
          slug: feedSlug.trim(),
          name: selectedKit?.name || feedSlug.trim(),
          description: selectedKit?.description || '',
          visibility: feedVisibility,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(json.error || '发布品牌套装订阅源失败');
        return;
      }
      await onChanged();
      onNotify?.('已发布跨空间品牌套装订阅源');
    } catch (err) {
      setError(err instanceof Error ? err.message : '发布品牌套装订阅源失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteFeed = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/resources/feeds?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setError(json.error || '移除品牌套装发布源失败');
        return;
      }
      await onChanged();
      onNotify?.('已停用并移除品牌套装发布源');
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除品牌套装发布源失败');
    } finally {
      setBusy(false);
    }
  };

  const originPrefix =
    typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';

  return localizeNode(
    <div
      className="od-safe-modal-overlay fixed inset-0 z-50 grid place-items-center bg-black/35 p-4"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="跨空间品牌套装分发与订阅"
        data-brand-kit-feeds-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="od-modal-max-h flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-[10px] border border-black/[0.12] bg-white shadow-[0_18px_48px_rgba(24,23,21,0.16)]"
      >
        <div className="flex items-center justify-between border-b border-black/[0.06] px-5 py-3.5">
          <div className="flex items-center gap-2 text-[14px] font-medium text-[#181715]">
            <Rss className="h-4 w-4 text-[#575652]" />
            <span>跨空间品牌套装分发与订阅</span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04] hover:text-[#181715]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center gap-1 border-b border-black/[0.06] bg-[#faf9f6] px-5 py-2 text-[12px]">
          <button
            type="button"
            onClick={() => setTab('subscribe')}
            className={`h-7 rounded-[6px] border px-3 text-[11.5px] transition ${
              tab === 'subscribe'
                ? 'border-transparent bg-[#181715] font-medium text-white'
                : 'border-transparent text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
            }`}
          >
            订阅总部或外部套装 ({subscriptions.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('publish')}
            className={`h-7 rounded-[6px] border px-3 text-[11.5px] transition ${
              tab === 'publish'
                ? 'border-transparent bg-[#181715] font-medium text-white'
                : 'border-transparent text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
            }`}
          >
            发布本空间套装源 ({feeds.length})
          </button>
        </div>

        {error && (
          <div className="border-b border-red-200 bg-red-50 px-5 py-2 text-[12px] text-red-700">
            {t(error)}
          </div>
        )}

        <div className="thin-scroll flex-1 space-y-4 overflow-y-auto p-5 text-[12px]">
          {tab === 'subscribe' ? (
            <>
              {canWriteResources ? (
                <form onSubmit={handleSubscribe} className="space-y-2.5 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3.5">
                  <div className="text-[11.5px] font-medium text-[#181715]">
                    新增品牌套装订阅（支持同实例 hidesign://feed/ 与远程 https://）
                  </div>
                  <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_160px_auto]">
                    <input
                      type="text"
                      value={subUrl}
                      onChange={(e) => setSubUrl(e.target.value)}
                      placeholder="hidesign://feed/hq-brand 或 https://.../api/resources/feeds/hq"
                      className="h-8 rounded-[6px] border border-black/[0.12] bg-white px-2.5 font-mono text-[11.5px] text-[#181715] outline-none focus:border-[#181715]"
                    />
                    <input
                      type="text"
                      value={subName}
                      onChange={(e) => setSubName(e.target.value)}
                      placeholder="可选显示别名"
                      className="h-8 rounded-[6px] border border-black/[0.12] bg-white px-2.5 text-[11.5px] text-[#181715] outline-none focus:border-[#181715]"
                    />
                    <button
                      type="submit"
                      disabled={busy || !subUrl.trim()}
                      className="inline-flex h-8 shrink-0 items-center justify-center rounded-[6px] border border-transparent bg-[#181715] px-3.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-45"
                    >
                      订阅并同步
                    </button>
                  </div>
                </form>
              ) : (
                <div className="rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3.5 text-[11.5px] text-[#68665f]">
                  当前为只读权限，可查看已订阅的品牌套装源（仅编辑者及以上角色可新增或同步订阅）。
                </div>
              )}

              {subscriptions.length === 0 ? (
                <div className="rounded-[8px] border border-dashed border-black/[0.1] bg-[#faf9f6] p-5 text-center text-[11.5px] text-[#8a8880]">
                  当前空间暂未订阅任何跨空间品牌套装
                </div>
              ) : (
                <div className="space-y-2">
                  {subscriptions.map((sub) => {
                    const isInternal = /^hidesign:\/\/feeds?\//i.test(sub.url);
                    return (
                      <div
                        key={sub.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-black/[0.08] bg-white p-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-[#181715]">
                              <RawText>{sub.name}</RawText>
                            </span>
                            <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] text-[#575652]">
                              {isInternal ? '同实例直连' : '远程同步'}
                            </span>
                            <span className="font-mono text-[10.5px] text-[#8a8880]">
                              {sub.itemCount} 项资产
                            </span>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[10.5px] text-[#8a8880]">
                            <RawText>{sub.url}</RawText>
                          </div>
                        </div>
                        {canWriteResources && (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleResync(sub.id)}
                              className="inline-flex h-7 items-center gap-1 rounded-[5px] border border-black/[0.12] bg-white px-2.5 text-[11px] text-[#181715] hover:bg-[#f4f3ef]"
                            >
                              <RefreshCw className="h-3 w-3" />
                              <span>同步</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleUnsubscribe(sub.id)}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] border border-black/[0.1] bg-white text-[#8a8880] hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                              title="取消订阅"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            <>
              {!canManageOfficialLock ? (
                <div className="rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-4 text-[11.5px] text-[#68665f]">
                  仅空间所有者或管理员可将本空间品牌套装发布为跨空间订阅源。
                </div>
              ) : brandKits.length === 0 ? (
                <div className="rounded-[8px] border border-dashed border-black/[0.1] bg-[#faf9f6] p-4 text-center text-[11.5px] text-[#8a8880]">
                  请先在当前空间创建至少 1 套品牌套装后再发布订阅源
                </div>
              ) : (
                <form onSubmit={handlePublishFeed} className="space-y-2.5 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3.5">
                  <div className="text-[11.5px] font-medium text-[#181715]">
                    将本空间品牌套装发布为订阅源
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <StudioSelect
                      aria-label="选择要发布的品牌套装"
                      value={feedKitId}
                      onChange={(e) => {
                        const val = e.target.value;
                        setFeedKitId(val);
                        const hit = brandKits.find((k) => k.id === val);
                        if (hit) setFeedSlug(hit.slug);
                      }}
                      className="h-8 rounded-[6px] border border-black/[0.12] bg-white px-2.5 text-[11.5px] text-[#181715]"
                    >
                      {brandKits.map((k) => (
                        <option key={k.id} value={k.id} data-i18n-raw="true">
                          {k.name}
                        </option>
                      ))}
                    </StudioSelect>
                    <input
                      type="text"
                      value={feedSlug}
                      onChange={(e) => setFeedSlug(e.target.value)}
                      placeholder="订阅标识 slug (如 hq-brand)"
                      className="h-8 rounded-[6px] border border-black/[0.12] bg-white px-2.5 font-mono text-[11.5px] text-[#181715] outline-none focus:border-[#181715]"
                    />
                    <StudioSelect
                      aria-label="订阅源可见权限"
                      value={feedVisibility}
                      onChange={(e) =>
                        setFeedVisibility(
                          e.target.value === 'public' ? 'public' : 'authenticated'
                        )
                      }
                      className="h-8 rounded-[6px] border border-black/[0.12] bg-white px-2.5 text-[11.5px] text-[#181715]"
                    >
                      <option value="authenticated">本平台登录成员可订阅</option>
                      <option value="public">公开只读订阅源</option>
                    </StudioSelect>
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={busy || !feedKitId || !feedSlug.trim()}
                      className="inline-flex h-8 items-center justify-center rounded-[6px] border border-transparent bg-[#181715] px-3.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-45"
                    >
                      发布套装源
                    </button>
                  </div>
                </form>
              )}

              {feeds.length > 0 && (
                <div className="space-y-2">
                  {feeds.map((f) => {
                    const internalUri = `hidesign://feed/${f.slug}`;
                    const httpsUri = `${originPrefix}/api/resources/feeds/${f.slug}`;
                    return (
                      <div
                        key={f.id}
                        className="space-y-2 rounded-[8px] border border-black/[0.08] bg-white p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-[#181715]">
                              <RawText>{f.name}</RawText>
                            </span>
                            <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] text-[#575652]">
                              {f.visibility === 'public' ? '公开只读' : '登录成员'}
                            </span>
                          </div>
                          {canManageOfficialLock && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleDeleteFeed(f.id)}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] border border-black/[0.1] bg-white text-[#8a8880] hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                              title="停用并移除发布源"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => copyVal(`int-${f.id}`, internalUri)}
                            className="inline-flex h-7 items-center gap-1 rounded-[5px] border border-black/[0.1] bg-[#faf9f6] px-2 font-mono text-[10.5px] text-[#181715] hover:border-black/[0.26]"
                          >
                            {copiedKey === `int-${f.id}` ? (
                              <Check className="h-3 w-3 text-emerald-700" />
                            ) : (
                              <Copy className="h-3 w-3 text-[#68665f]" />
                            )}
                            <RawText>{internalUri}</RawText>
                          </button>
                          <button
                            type="button"
                            onClick={() => copyVal(`ext-${f.id}`, httpsUri)}
                            className="inline-flex h-7 items-center gap-1 rounded-[5px] border border-black/[0.1] bg-[#faf9f6] px-2 font-mono text-[10.5px] text-[#181715] hover:border-black/[0.26]"
                          >
                            {copiedKey === `ext-${f.id}` ? (
                              <Check className="h-3 w-3 text-emerald-700" />
                            ) : (
                              <Copy className="h-3 w-3 text-[#68665f]" />
                            )}
                            <span>复制 HTTPS 地址</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
