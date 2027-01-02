'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Image as ImageIcon,
  Palette,
  Plus,
  Trash2,
  Type,
  Upload,
  X,
} from 'lucide-react';
import {
  buildBrandAssetsFontFaceCss,
  type WorkspaceBrandAssetKind,
  type WorkspaceBrandAssetRecord,
} from '@hidesign/shared';
import { copyTextToClipboard } from '../../lib/clipboard';
import { RawText, useI18n } from '../../lib/i18n';
import { InfoTip } from './InfoTip';
import { StudioSelect } from './StudioSelect';

export interface BrandAssetsModalProps {
  open: boolean;
  assets: WorkspaceBrandAssetRecord[];
  canWrite?: boolean;
  activeTargetTag?: string;
  onApplyAssetToTarget?: (asset: WorkspaceBrandAssetRecord) => void;
  onUploadAsset: (input: {
    kind: WorkspaceBrandAssetKind;
    name: string;
    dataUrl: string;
    fontFamily?: string;
    fontWeight?: string;
  }) => Promise<void>;
  onDeleteAsset: (assetId: string) => Promise<void>;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取本地文件失败'));
    reader.readAsDataURL(file);
  });
}

export const BrandAssetsModal: React.FC<BrandAssetsModalProps> = ({
  open,
  assets,
  canWrite = true,
  activeTargetTag,
  onApplyAssetToTarget,
  onUploadAsset,
  onDeleteAsset,
  onClose,
}) => {
  const { isEn, t, localizeNode } = useI18n();
  const [filterKind, setFilterKind] = useState<'all' | WorkspaceBrandAssetKind>('all');
  const [uploadKind, setUploadKind] = useState<WorkspaceBrandAssetKind>('logo');
  const [fontFamilyDraft, setFontFamilyDraft] = useState('');
  const [fontWeightDraft, setFontWeightDraft] = useState('400');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  const fontFaceCss = useMemo(() => buildBrandAssetsFontFaceCss(assets), [assets]);

  const filteredAssets = useMemo(
    () => (filterKind === 'all' ? assets : assets.filter((a) => a.kind === filterKind)),
    [assets, filterKind]
  );

  if (!open) return null;

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setUploading(true);
    try {
      const fontExtMatch = file.name.match(/\.(woff2|woff|ttf|otf)$/i);
      const isFontFile =
        Boolean(fontExtMatch) ||
        /^font\/(?:woff2?|ttf|otf|sfnt)$/i.test(file.type);
      const effectiveKind: WorkspaceBrandAssetKind = isFontFile
        ? 'font'
        : uploadKind === 'font'
          ? 'image'
          : uploadKind;
      let dataUrl = await readFileAsDataUrl(file);
      if (isFontFile && dataUrl.startsWith('data:application/octet-stream')) {
        const ext = (fontExtMatch?.[1] || 'woff2').toLowerCase();
        dataUrl = dataUrl.replace(/^data:application\/octet-stream/, `data:font/${ext}`);
      }
      const cleanBaseName = file.name.replace(/\.[a-z0-9]{2,6}$/i, '').trim() || 'Brand Asset';
      await onUploadAsset({
        kind: effectiveKind,
        name: cleanBaseName,
        dataUrl,
        ...(effectiveKind === 'font'
          ? {
              fontFamily: fontFamilyDraft.trim() || cleanBaseName,
              fontWeight: fontWeightDraft.trim() || '400',
            }
          : {}),
      });
      setFontFamilyDraft('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '品牌资产上传失败');
    } finally {
      setUploading(false);
    }
  };

  const handleCopySnippet = (asset: WorkspaceBrandAssetRecord) => {
    const text =
      asset.kind === 'font'
        ? `font-family: "${asset.fontFamily || asset.name}", sans-serif;`
        : asset.dataUrl;
    void copyTextToClipboard(text);
    setCopiedId(asset.id);
    setTimeout(() => setCopiedId(null), 1600);
  };

  return localizeNode(
    <div
      className="od-safe-modal-overlay fixed inset-0 z-50 grid place-items-center bg-black/35 p-4"
      onClick={onClose}
    >
      {fontFaceCss && <style dangerouslySetInnerHTML={{ __html: fontFaceCss }} />}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="空间品牌资产库"
        data-hidesign-brand-assets-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="od-modal-max-h flex max-h-[84vh] w-full max-w-3xl flex-col overflow-hidden rounded-[10px] border border-black/[0.12] bg-white shadow-[0_18px_48px_rgba(24,23,21,0.16)]"
      >
        <div className="flex items-center justify-between border-b border-black/[0.06] px-4 py-3 sm:px-5">
          <div className="flex items-center gap-1.5">
            <h2 className="text-[14.5px] font-medium text-[#181715]">空间品牌资产库</h2>
            <InfoTip
              size="xs"
              align="start"
              label="品牌资产说明"
              content="管理空间级品牌 Logo、配图与 .woff2 自定义字体，可在直改面板直接选用。"
            />
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1.5 text-[#8a8880] hover:bg-black/[0.04]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {canWrite && (
          <div className="border-b border-black/[0.06] bg-[#faf9f6] px-4 py-3 sm:px-5">
            <input
              ref={fileInputRef}
              type="file"
              accept={
                uploadKind === 'font'
                  ? '.woff2,.woff,.ttf,.otf,font/woff2,font/woff,font/ttf,font/otf'
                  : 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml,.woff2,.woff,.ttf,.otf'
              }
              className="hidden"
              onChange={(e) => void handleFileChange(e)}
            />
            <div className="flex flex-wrap items-center gap-2">
              <StudioSelect
                size="xs"
                aria-label="上传资产类型"
                value={uploadKind}
                onChange={(e) => setUploadKind(e.target.value as WorkspaceBrandAssetKind)}
                wrapperClassName="h-8 w-[136px] shrink-0 rounded-[7px] border border-black/[0.12] bg-white px-2.5 text-[12px] text-[#181715]"
              >
                <option value="logo">品牌 Logo</option>
                <option value="image">品牌配图</option>
                <option value="font">字体 (.woff2)</option>
              </StudioSelect>

              {uploadKind === 'font' && (
                <>
                  <input
                    value={fontFamilyDraft}
                    onChange={(e) => setFontFamilyDraft(e.target.value)}
                    placeholder="字体族名称（如 Brand Sans）"
                    className="h-8 min-w-[160px] flex-1 rounded-[7px] border border-black/[0.12] bg-white px-2.5 text-[12px] text-[#181715] outline-none focus:border-black/[0.3]"
                  />
                  <StudioSelect
                    size="xs"
                    aria-label="字重范围"
                    value={fontWeightDraft}
                    onChange={(e) => setFontWeightDraft(e.target.value)}
                    wrapperClassName="h-8 w-[112px] shrink-0 rounded-[7px] border border-black/[0.12] bg-white px-2.5 text-[12px] text-[#181715]"
                  >
                    <option value="100 900">可变 100-900</option>
                    <option value="400">常规 400</option>
                    <option value="500">中等 500</option>
                    <option value="600">半粗 600</option>
                    <option value="700">粗体 700</option>
                  </StudioSelect>
                </>
              )}

              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#181715] px-3.5 text-[12px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-45"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>
                  {uploading
                    ? '上传中...'
                    : uploadKind === 'font'
                      ? '选择 .woff2 字体上传'
                      : '上传图片 / SVG'}
                </span>
              </button>
            </div>
            {error && (
              <div className="mt-2 rounded-[6px] border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11.5px] text-red-700">
                {t(error)}
              </div>
            )}
          </div>
        )}

        <div className="flex items-center justify-between border-b border-black/[0.06] px-4 py-2 text-[11.5px] sm:px-5">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: 'all', label: `全部 (${assets.length})` },
                {
                  id: 'logo',
                  label: `Logo (${assets.filter((a) => a.kind === 'logo').length})`,
                },
                {
                  id: 'image',
                  label: `配图 (${assets.filter((a) => a.kind === 'image').length})`,
                },
                {
                  id: 'font',
                  label: `字体 (${assets.filter((a) => a.kind === 'font').length})`,
                },
              ] as const
            ).map((tabItem) => (
              <button
                key={tabItem.id}
                type="button"
                onClick={() => setFilterKind(tabItem.id)}
                className={`rounded-[6px] px-2.5 py-1 transition ${
                  filterKind === tabItem.id
                    ? 'bg-[#181715] font-medium text-white'
                    : 'text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
                }`}
              >
                {tabItem.label}
              </button>
            ))}
          </div>
          <span className="text-[11px] text-[#8a8880]">单文件上限 2MB · SVG 自动安全净化</span>
        </div>

        <div className="thin-scroll flex-1 overflow-y-auto p-4 sm:p-5">
          {filteredAssets.length === 0 ? (
            <div className="rounded-[9px] border border-dashed border-black/[0.1] bg-[#faf9f6] px-6 py-12 text-center">
              <div className="mx-auto grid h-9 w-9 place-items-center rounded-[8px] border border-black/[0.08] bg-white text-[#68665f]">
                <Palette className="h-4 w-4" />
              </div>
              <div className="mt-2.5 text-[13px] font-medium text-[#181715]">
                当前分类暂无品牌资产
              </div>
              <p className="mt-1 text-[11.5px] text-[#8a8880]">
                上传品牌 SVG/PNG Logo、产品配图或 .woff2 字体文件后，全空间原型均可直接复用。
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              {filteredAssets.map((asset) => (
                <div
                  key={asset.id}
                  data-brand-asset-id={asset.id}
                  className="flex flex-col justify-between overflow-hidden rounded-[8px] border border-black/[0.09] bg-white"
                >
                  <div
                    data-brand-asset-preview={asset.kind}
                    className={`flex h-28 items-center justify-center border-b border-black/[0.06] p-3 ${
                      asset.kind === 'font'
                        ? 'bg-[#faf9f6]'
                        : 'od-asset-transparency-grid'
                    }`}
                  >
                    {asset.kind === 'font' ? (
                      <div className="text-center">
                        <div
                          data-i18n-raw="true"
                          style={{
                            fontFamily: `"${asset.fontFamily || asset.name}", sans-serif`,
                          }}
                          className="text-[22px] leading-tight text-[#181715]"
                        >
                          {isEn ? 'Aa Bb 0123' : 'Aa 永 0123'}
                        </div>
                        <div className="mt-1 font-mono text-[10px] text-[#8a8880]">
                          <RawText>{asset.fontFamily || asset.name}</RawText> ·{' '}
                          <RawText>
                            {asset.mimeType?.includes('otf')
                              ? 'otf'
                              : asset.mimeType?.includes('ttf')
                                ? 'ttf'
                                : asset.mimeType === 'font/woff'
                                  ? 'woff'
                                  : 'woff2'}
                          </RawText>
                        </div>
                      </div>
                    ) : (
                      <img
                        src={asset.dataUrl}
                        alt={asset.name}
                        data-i18n-raw="true"
                        className="max-h-20 max-w-full object-contain"
                      />
                    )}
                  </div>

                  <div className="p-3">
                    <div className="flex items-center justify-between gap-1.5">
                      <span
                        data-i18n-raw="true"
                        className="truncate text-[12.5px] font-medium text-[#181715]"
                        title={asset.name}
                      >
                        <RawText>{asset.name}</RawText>
                      </span>
                      <span className="shrink-0 rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] text-[#575652]">
                        {asset.kind === 'logo'
                          ? 'Logo'
                          : asset.kind === 'font'
                            ? asset.mimeType?.includes('otf')
                              ? 'OTF'
                              : asset.mimeType?.includes('ttf')
                                ? 'TTF'
                                : asset.mimeType === 'font/woff'
                                  ? 'WOFF'
                                  : 'WOFF2'
                            : '配图'}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-[10.5px] text-[#8a8880]">
                      {formatBytes(asset.byteSize)}
                    </div>

                    <div className="mt-2.5 flex items-center gap-1.5">
                      {onApplyAssetToTarget && (
                        <button
                          type="button"
                          onClick={() => {
                            onApplyAssetToTarget(asset);
                            onClose();
                          }}
                          className="inline-flex flex-1 items-center justify-center gap-1 rounded-[6px] border border-transparent bg-[#181715] px-2 py-1 text-[11px] font-medium text-white hover:bg-[#2e2c29]"
                        >
                          {asset.kind === 'font' ? (
                            <>
                              <Type className="h-3 w-3" /> 应用字体
                            </>
                          ) : activeTargetTag === 'img' ? (
                            <>
                              <ImageIcon className="h-3 w-3" /> 替换图片
                            </>
                          ) : (
                            <>
                              <Plus className="h-3 w-3" /> 插入节点
                            </>
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleCopySnippet(asset)}
                        className="inline-flex items-center justify-center gap-1 rounded-[6px] border border-black/[0.12] bg-white px-2 py-1 text-[11px] text-[#3d3c37] hover:bg-[#f4f3ef]"
                        title={
                          asset.kind === 'font'
                            ? isEn
                              ? 'Copy CSS font-family rule'
                              : '复制 CSS font-family 声明'
                            : isEn
                              ? 'Copy Base64 Data URL'
                              : '复制 Data URL'
                        }
                      >
                        {copiedId === asset.id ? (
                          <Check className="h-3 w-3 text-emerald-700" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {!onApplyAssetToTarget && (
                          <span>{copiedId === asset.id ? '已复制' : '复制'}</span>
                        )}
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          onClick={() => void onDeleteAsset(asset.id)}
                          className="rounded-[6px] border border-black/[0.1] bg-white p-1 text-[#8a8880] hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                          title="删除品牌资产"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
