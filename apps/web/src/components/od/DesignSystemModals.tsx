'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { compressImageFileToDataUrl } from '../../lib/imageUtils';
import { copyTextToClipboard } from '../../lib/clipboard';
import {
  hydrateMemoryFontCacheFromStorage,
  prewarmWebFontsForHtml,
} from '../../lib/parentFontCache';
import { wrapDesignSystemSpecimenSrcDoc } from '../../lib/versionPreviewDoc';
import { RawText, useI18n } from '../../lib/i18n';
import { InfoTip } from './InfoTip';
import { StudioSelect } from './StudioSelect';
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Globe,
  ImagePlus,
  LayoutGrid,
  Loader2,
  Monitor,
  Pencil,
  RotateCcw,
  Rss,
  Save,
  SlidersHorizontal,
  Smartphone,
  SwatchBook,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  COMMON_ACCENT_SWATCHES,
  DESIGN_SYSTEM_BODY_FONT_PRESETS,
  DESIGN_SYSTEM_CATEGORIES,
  DESIGN_SYSTEM_DISPLAY_FONT_PRESETS,
  DESIGN_SYSTEM_MOOD_OPTIONS,
  FALLBACK_DESIGN_MD_HEADER_RE,
  applyMoodChangeToStructuredTokens,
  applyStructuredTokensToDrafts,
  buildCustomSpecimenHtml,
  buildDesignSystemExportPackage,
  buildResourcesFontFaceCss,
  buildW3cDtcgTokensJson,
  computeContrastOnColor,
  computeContrastRatio,
  extractStructuredTokensFromBundle,
  getDefaultFontsForMood,
  getDesignSystemSourceBadgeLabel,
  getDesignSystemSourceType,
  haveStructuredVisualTokensChanged,
  isDarkHexColor,
  isLocalCliProvider,
  isValidCssColorInput,
  localizeDesignSystemDescription,
  normalizeToHex6,
  parseTokensCssVars,
  type AssetCatalog,
  type ByokProviderConfig,
  type DesignSystemCatalogItem,
  type DesignSystemLinkedResources,
  type DesignSystemStyleMood,
  type FontStackPreset,
  type StructuredDesignSystemTokens,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import { extractSourceDisplayHost } from '../../lib/designSystemDisplay';

export type DesignSystemModalTab = 'specimen' | 'edit' | 'design-md' | 'tokens';

export interface LoadedDesignSystemBundle {
  slug: string;
  designMd: string;
  tokensCss: string;
  componentsHtml: string;
  isCustom?: boolean;
}

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function matchFontPresetId(stack: string, presets: readonly FontStackPreset[]): string {
  const normalized = stack.trim().replace(/\s+/g, ' ');
  const found = presets.find((p) => p.stack.trim().replace(/\s+/g, ' ') === normalized);
  return found ? found.id : '__custom__';
}

function areStructuredFormsEqual(
  a: StructuredDesignSystemTokens | null,
  b: StructuredDesignSystemTokens | null
): boolean {
  if (!a || !b) return a === b;
  return (
    a.name === b.name &&
    a.category === b.category &&
    a.description === b.description &&
    a.styleMood === b.styleMood &&
    a.accentColor === b.accentColor &&
    a.bgColor === b.bgColor &&
    a.surfaceColor === b.surfaceColor &&
    a.inkColor === b.inkColor &&
    a.mutedColor === b.mutedColor &&
    a.borderColor === b.borderColor &&
    a.radiusPx === b.radiusPx &&
    a.fontDisplay === b.fontDisplay &&
    a.fontBody === b.fontBody
  );
}

const CANONICAL_CATEGORY_LABELS = new Set(DESIGN_SYSTEM_CATEGORIES.map((c) => c.label));

export const DesignSystemCategoryField: React.FC<{
  value: string;
  onChange: (next: string) => void;
  compact?: boolean;
}> = ({ value, onChange, compact = false }) => {
  const { localizeNode } = useI18n();
  const trimmed = value.trim();
  const isCanonical = CANONICAL_CATEGORY_LABELS.has(trimmed);
  const [customMode, setCustomMode] = useState(!isCanonical && Boolean(trimmed));

  useEffect(() => {
    if (CANONICAL_CATEGORY_LABELS.has(value.trim())) {
      setCustomMode(false);
    } else if (value.trim()) {
      setCustomMode(true);
    }
  }, [value]);

  const selectValue = customMode ? '__custom__' : isCanonical ? trimmed : '品牌定制';

  return localizeNode(
    <div className="space-y-1.5">
      <StudioSelect
        size="md"
        value={selectValue}
        onChange={(e) => {
          if (e.target.value === '__custom__') {
            setCustomMode(true);
            return;
          }
          setCustomMode(false);
          onChange(e.target.value);
        }}
        className={`rounded-[7px] border border-black/[0.1] bg-[#faf9f6] text-[12px] transition focus-within:border-black/[0.3] focus-within:bg-white ${
          compact ? 'px-2.5 py-1.5' : 'px-3 py-2'
        }`}
      >
        {DESIGN_SYSTEM_CATEGORIES.map((cat) => (
          <option key={cat.id} value={cat.label}>
            {cat.label}
          </option>
        ))}
        <option value="__custom__">自定义分类...</option>
      </StudioSelect>
      {customMode && (
        <input
          value={value}
          maxLength={24}
          onChange={(e) => onChange(e.target.value)}
          placeholder="输入自定义分类名称"
          className="w-full rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1 text-[11.5px] text-[#181715] outline-none focus:border-black/[0.3] focus:bg-white"
        />
      )}
    </div>
  );
};

const ColorFieldControl: React.FC<{
  label: string;
  tokenHint: string;
  value: string;
  fallbackHex: string;
  onChange: (next: string) => void;
}> = ({ label, tokenHint, value, fallbackHex, onChange }) => {
  const { localizeNode } = useI18n();
  const valid = isValidCssColorInput(value);
  return localizeNode(
    <label className="block space-y-1">
      <div className="flex items-center justify-between gap-1">
        <span className="text-[11px] font-medium text-[#57554e]">{label}</span>
        <span className="font-mono text-[9.5px] text-[#9c9a92]">{tokenHint}</span>
      </div>
      <div
        className={`flex items-center gap-1.5 rounded-[7px] border bg-[#faf9f6] px-2 py-1.5 transition focus-within:bg-white ${
          valid
            ? 'border-black/[0.1] focus-within:border-black/[0.3]'
            : 'border-red-300 bg-red-50/40 focus-within:border-red-400'
        }`}
      >
        <input
          type="color"
          aria-label={`${label}取色器`}
          value={normalizeToHex6(value, fallbackHex)}
          onChange={(e) => onChange(e.target.value)}
          className="h-4 w-4 shrink-0 cursor-pointer rounded-[4px]"
        />
        <input
          type="text"
          aria-label={`${label}色值`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
          className="w-full min-w-0 bg-transparent font-mono text-[10.5px] text-[#181715] outline-none"
        />
      </div>
    </label>
  );
};

export const DesignSystemPreviewModal: React.FC<{
  open: boolean;
  item: DesignSystemCatalogItem | null;
  initialTab?: DesignSystemModalTab;
  actionLabel?: string;
  canWriteDesignSystem?: boolean;
  canApply?: boolean;
  workspaceResources?: readonly WorkspaceResourceRecord[];
  onApply: (item: DesignSystemCatalogItem) => void;
  onUpdated?: (
    item: DesignSystemCatalogItem,
    catalog?: AssetCatalog,
    bundle?: LoadedDesignSystemBundle
  ) => void;
  onDuplicated?: (item: DesignSystemCatalogItem, catalog?: AssetCatalog) => void;
  onDeleted?: (slug: string, catalog?: AssetCatalog) => void;
  onTabChange?: (tab: DesignSystemModalTab) => void;
  onRegisterCloseGuard?: (
    guard: { isDirty: () => boolean; promptClose: () => void } | null
  ) => void;
  onRequireAuth?: () => void;
  onClose: () => void;
}> = ({
  open,
  item,
  initialTab = 'specimen',
  actionLabel = '应用此设计规范',
  canWriteDesignSystem = true,
  canApply = true,
  workspaceResources = [],
  onApply,
  onUpdated,
  onDuplicated,
  onDeleted,
  onTabChange,
  onRegisterCloseGuard,
  onRequireAuth,
  onClose,
}) => {
  const { locale, t, localizeNode } = useI18n();
  const [tab, setTab] = useState<DesignSystemModalTab>(() => {
    const targetIsCustom = Boolean(item?.isCustom || (item?.slug && /^custom-/i.test(item.slug)));
    return initialTab === 'edit' && (!targetIsCustom || !canWriteDesignSystem)
      ? 'specimen'
      : initialTab;
  });
  const [bundle, setBundle] = useState<LoadedDesignSystemBundle | null>(null);
  const [bundleRev, setBundleRev] = useState(0);
  const [editIframeKeyRev, setEditIframeKeyRev] = useState(0);
  const [savedForm, setSavedForm] = useState<StructuredDesignSystemTokens | null>(null);
  const [tokensFormBase, setTokensFormBase] = useState<StructuredDesignSystemTokens | null>(null);
  const [tokensCssBase, setTokensCssBase] = useState('');
  const [draftForm, setDraftForm] = useState<StructuredDesignSystemTokens | null>(null);
  const [draftDesignMd, setDraftDesignMd] = useState('');
  const [draftTokensCss, setDraftTokensCss] = useState('');
  const [designMdTouched, setDesignMdTouched] = useState(false);
  const [tokensCssTouched, setTokensCssTouched] = useState(false);
  const [customDisplayFontOpen, setCustomDisplayFontOpen] = useState(false);
  const [customBodyFontOpen, setCustomBodyFontOpen] = useState(false);
  const [editIframeSeedDoc, setEditIframeSeedDoc] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [copied, setCopied] = useState(false);
  const [previewNarrow, setPreviewNarrow] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const prevOpenSlugRef = useRef<string | null>(null);
  const liveIframeRef = useRef<HTMLIFrameElement | null>(null);
  const isDirtyRef = useRef(false);
  const justSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const isCustom = Boolean(item?.isCustom || bundle?.isCustom);
  const canEditCustom = isCustom && canWriteDesignSystem;
  const [draftLinkedResources, setDraftLinkedResources] = useState<DesignSystemLinkedResources>(
    () => item?.linkedResources || {}
  );
  const workspaceFonts = useMemo(
    () => workspaceResources.filter((r) => r.kind === 'font' && !r.deprecated && !r.projectId),
    [workspaceResources]
  );
  const workspaceLogos = useMemo(
    () => workspaceResources.filter((r) => r.kind === 'vector' && !r.deprecated && !r.projectId),
    [workspaceResources]
  );
  const workspaceFontFaceCss = useMemo(
    () =>
      buildResourcesFontFaceCss(
        workspaceFonts,
        (f) => `/api/resources/blob/${f.sha256}`
      ),
    [workspaceFonts]
  );

  useEffect(() => {
    if (!canEditCustom) {
      if (tab === 'edit') setTab('specimen');
      setConfirmDelete(false);
    }
  }, [canEditCustom, tab]);

  const prevInitialTabRef = useRef<DesignSystemModalTab>(initialTab);
  useEffect(() => {
    if (prevInitialTabRef.current === initialTab) return;
    prevInitialTabRef.current = initialTab;
    if (!open || !item || isDirtyRef.current) return;
    const targetIsCustom = Boolean(item.isCustom || /^custom-/i.test(item.slug));
    const safeNextTab: DesignSystemModalTab =
      initialTab === 'edit' && (!targetIsCustom || !canWriteDesignSystem)
        ? 'specimen'
        : initialTab;
    setTab(safeNextTab);
  }, [initialTab, open, item, canWriteDesignSystem]);

  useEffect(() => {
    if (!open || !item) return;
    onTabChange?.(tab);
  }, [open, item, tab, onTabChange]);

  const linkedChanged =
    JSON.stringify(draftLinkedResources || {}) !==
    JSON.stringify(item?.linkedResources || {});

  const isDirty = Boolean(
    canEditCustom &&
      bundle !== null &&
      (!areStructuredFormsEqual(draftForm, savedForm) ||
        draftDesignMd !== bundle.designMd ||
        draftTokensCss !== bundle.tokensCss ||
        linkedChanged)
  );
  isDirtyRef.current = isDirty;

  useEffect(() => {
    if (!open || !item || !onRegisterCloseGuard) return;
    onRegisterCloseGuard({
      isDirty: () => isDirtyRef.current,
      promptClose: () => setConfirmClose(true),
    });
    return () => {
      onRegisterCloseGuard(null);
    };
  }, [open, item, onRegisterCloseGuard]);

  const lastHydratedSigRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (justSavedTimerRef.current) clearTimeout(justSavedTimerRef.current);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const hydrateFromLoaded = useCallback(
    (
      targetItem: DesignSystemCatalogItem,
      loaded: LoadedDesignSystemBundle,
      opts?: { preserveEditIframe?: boolean }
    ) => {
      const extracted = extractStructuredTokensFromBundle(
        targetItem,
        loaded.tokensCss,
        loaded.designMd
      );
      lastHydratedSigRef.current = [
        targetItem.slug,
        targetItem.name,
        targetItem.category,
        targetItem.description,
        targetItem.swatch.accent,
        targetItem.swatch.bg,
        targetItem.swatch.ink,
      ].join('|');
      setBundle(loaded);
      setBundleRev((v) => v + 1);
      setSavedForm(extracted);
      setTokensFormBase(extracted);
      setTokensCssBase(loaded.tokensCss);
      setDraftForm(extracted);
      setDraftDesignMd(loaded.designMd);
      setDraftTokensCss(loaded.tokensCss);
      setDraftLinkedResources(targetItem.linkedResources || {});
      setDesignMdTouched(false);
      setTokensCssTouched(false);
      setCustomDisplayFontOpen(
        matchFontPresetId(extracted.fontDisplay, DESIGN_SYSTEM_DISPLAY_FONT_PRESETS) === '__custom__'
      );
      setCustomBodyFontOpen(
        matchFontPresetId(extracted.fontBody, DESIGN_SYSTEM_BODY_FONT_PRESETS) === '__custom__'
      );
      if (!opts?.preserveEditIframe) {
        setEditIframeKeyRev((v) => v + 1);
        setEditIframeSeedDoc(
          wrapDesignSystemSpecimenSrcDoc(
            buildCustomSpecimenHtml({
              name: extracted.name || targetItem.name,
              category: extracted.category || targetItem.category,
              description: extracted.description,
              tokensCss: [loaded.tokensCss, workspaceFontFaceCss].filter(Boolean).join('\n'),
              locale,
            })
          )
        );
      }
      setConfirmClose(false);
    },
    [locale, workspaceFontFaceCss]
  );

  useEffect(() => {
    if (!open || !item) {
      prevOpenSlugRef.current = null;
      lastHydratedSigRef.current = null;
      setConfirmClose(false);
      setConfirmDelete(false);
      setJustSaved(false);
      return;
    }
    const isNewTarget = prevOpenSlugRef.current !== item.slug;
    const itemSig = [
      item.slug,
      item.name,
      item.category,
      item.description,
      item.swatch.accent,
      item.swatch.bg,
      item.swatch.ink,
    ].join('|');
    prevOpenSlugRef.current = item.slug;
    if (isNewTarget) {
      const targetIsCustom = Boolean(item.isCustom || /^custom-/i.test(item.slug));
      setTab(
        initialTab === 'edit' && (!targetIsCustom || !canWriteDesignSystem)
          ? 'specimen'
          : initialTab
      );
      setBundle(null);
      setSavedForm(null);
      setTokensFormBase(null);
      setTokensCssBase('');
      setDraftForm(null);
      setDraftDesignMd('');
      setDraftTokensCss('');
      setEditIframeSeedDoc('');
      setDesignMdTouched(false);
      setTokensCssTouched(false);
      setConfirmDelete(false);
      setConfirmClose(false);
      setActionError(null);
      setJustSaved(false);
      setPreviewNarrow(false);
      setLoading(true);
    } else if (isDirtyRef.current || lastHydratedSigRef.current === itemSig) {
      // Never clobber active unsaved edits or redundantly re-fetch what we just saved
      return;
    }
    let cancelled = false;
    Promise.all([
      fetch(`/api/assets?designSystem=${encodeURIComponent(item.slug)}`, { cache: 'no-store' }),
      hydrateMemoryFontCacheFromStorage(),
    ])
      .then(async ([r]) => {
        const json = (await r.json().catch(() => null)) as {
          designSystem?: LoadedDesignSystemBundle;
          error?: string;
        } | null;
        if (!r.ok || !json?.designSystem) {
          throw new Error(json?.error || `加载设计规范失败 (HTTP ${r.status})`);
        }
        return json.designSystem;
      })
      .then((loaded) => {
        if (cancelled) return;
        if (!isNewTarget && isDirtyRef.current) return;
        void prewarmWebFontsForHtml([
          {
            html: loaded.componentsHtml || '',
            extraCssList: [loaded.tokensCss || ''],
          },
        ]);
        hydrateFromLoaded(item, loaded);
      })
      .catch((err) => {
        if (cancelled) return;
        setActionError(err instanceof Error ? err.message : '加载设计规范失败，请重试');
      })
      .finally(() => {
        if (!cancelled && isNewTarget) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    item?.slug,
    item?.name,
    item?.category,
    item?.description,
    item?.swatch.accent,
    item?.swatch.bg,
    item?.swatch.ink,
    initialTab,
    hydrateFromLoaded,
  ]);

  const validationError = useMemo(() => {
    if (!isCustom || !draftForm) return null;
    if (!draftForm.name.trim()) return '请填写规范名称';
    if (!draftTokensCss.trim()) return 'tokens.css 不能为空';
    const colorChecks: Array<[string, string]> = [
      ['强调色', draftForm.accentColor],
      ['画布底色', draftForm.bgColor],
      ['表面卡片', draftForm.surfaceColor],
      ['主文字', draftForm.inkColor],
      ['次级文字', draftForm.mutedColor],
      ['分割线', draftForm.borderColor],
    ];
    for (const [label, val] of colorChecks) {
      if (!isValidCssColorInput(val)) {
        return `${label}色值格式无效（支持 #RGB / #RRGGBB、rgb()/rgba()、hsl() 或 oklch()）`;
      }
    }
    return null;
  }, [isCustom, draftForm, draftTokensCss]);

  const postLiveSpecimenUpdate = useCallback(() => {
    if (!isCustom || !draftForm || !liveIframeRef.current?.contentWindow) return;
    const vars = parseTokensCssVars(draftTokensCss);
    const rawCat = draftForm.category.trim() || item?.category || (locale === 'en' ? 'Custom Visual System' : '自定义视觉规范');
    liveIframeRef.current.contentWindow.postMessage(
      {
        type: 'HIDESIGN_SPECIMEN_LIVE_UPDATE',
        locale,
        name: draftForm.name.trim() || item?.name || (locale === 'en' ? 'Custom System' : '自定义规范'),
        category: locale === 'en' ? t(rawCat) : rawCat,
        description: draftForm.description.trim(),
        tokensCss: [draftTokensCss, workspaceFontFaceCss].filter(Boolean).join('\n'),
        labels: {
          bg: vars['--bg'] || draftForm.bgColor,
          surface: vars['--surface'] || draftForm.surfaceColor,
          fg: vars['--fg'] || vars['--ink'] || draftForm.inkColor,
          accent: vars['--accent'] || draftForm.accentColor,
          radius: vars['--radius-md'] || vars['--radius'] || `${draftForm.radiusPx}px`,
        },
      },
      '*'
    );
  }, [isCustom, draftForm, draftTokensCss, workspaceFontFaceCss, item?.name, item?.category, locale, t]);

  useEffect(() => {
    if (!open || !isCustom) return;
    if (tab === 'edit') {
      postLiveSpecimenUpdate();
    }
  }, [open, isCustom, tab, postLiveSpecimenUpdate]);

  const requestClose = useCallback(() => {
    if (saving || duplicating) return;
    if (isDirtyRef.current) {
      setConfirmClose(true);
      return;
    }
    onClose();
  }, [saving, duplicating, onClose]);

  const handleSaveCustom = useCallback(async (): Promise<DesignSystemCatalogItem | null> => {
    if (!item || !isCustom || saving || !draftForm || !savedForm) return null;
    if (validationError) {
      setActionError(validationError);
      return null;
    }
    setSaving(true);
    setActionError(null);
    try {
      const payload: Record<string, unknown> = {
        slug: item.slug,
        name: draftForm.name.trim(),
        category: draftForm.category.trim() || '自定义品牌',
        description: draftForm.description.trim(),
        linkedResources: draftLinkedResources,
      };

      if (tokensCssTouched) {
        payload.tokensCss = draftTokensCss;
        if (designMdTouched || (bundle && draftDesignMd !== bundle.designMd)) {
          payload.designMd = draftDesignMd;
        }
      } else {
        if (haveStructuredVisualTokensChanged(savedForm, draftForm)) {
          payload.styleMood = draftForm.styleMood;
          payload.accentColor = draftForm.accentColor.trim();
          payload.bgColor = draftForm.bgColor.trim();
          payload.surfaceColor = draftForm.surfaceColor.trim();
          payload.inkColor = draftForm.inkColor.trim();
          payload.mutedColor = draftForm.mutedColor.trim();
          payload.borderColor = draftForm.borderColor.trim();
          payload.radiusPx = draftForm.radiusPx;
          payload.fontDisplay = draftForm.fontDisplay.trim();
          payload.fontBody = draftForm.fontBody.trim();
        }
        if (designMdTouched) {
          payload.designMd = draftDesignMd;
        }
      }

      const res = await fetch('/api/assets', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => null)) as {
        designSystem?: DesignSystemCatalogItem;
        catalog?: AssetCatalog;
        bundle?: LoadedDesignSystemBundle;
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setActionError('请先登录工作空间后再保存设计规范');
        return null;
      }
      if (!res.ok || !json?.designSystem) {
        setActionError(json?.error || `保存失败 (HTTP ${res.status})`);
        return null;
      }

      let nextBundle = json.bundle;
      if (!nextBundle) {
        const refreshed = (await fetch(`/api/assets?designSystem=${encodeURIComponent(item.slug)}`, {
          cache: 'no-store',
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)) as { designSystem?: LoadedDesignSystemBundle } | null;
        nextBundle = refreshed?.designSystem;
      }
      if (nextBundle) {
        hydrateFromLoaded(json.designSystem, nextBundle, { preserveEditIframe: true });
      }
      setJustSaved(true);
      if (justSavedTimerRef.current) clearTimeout(justSavedTimerRef.current);
      justSavedTimerRef.current = setTimeout(() => {
        justSavedTimerRef.current = null;
        setJustSaved(false);
      }, 2000);
      onUpdated?.(json.designSystem, json.catalog, nextBundle);
      return json.designSystem;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '网络异常，保存失败');
      return null;
    } finally {
      setSaving(false);
    }
  }, [
    item,
    isCustom,
    saving,
    draftForm,
    savedForm,
    validationError,
    tokensCssTouched,
    draftTokensCss,
    designMdTouched,
    bundle,
    draftDesignMd,
    draftLinkedResources,
    hydrateFromLoaded,
    onUpdated,
    onRequireAuth,
  ]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        if (isCustom) {
          e.preventDefault();
          e.stopPropagation();
          if (isDirtyRef.current && !saving && !validationError) {
            void handleSaveCustom();
          }
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        if (confirmDelete) {
          setConfirmDelete(false);
          return;
        }
        if (confirmClose) {
          setConfirmClose(false);
          return;
        }
        requestClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [
    open,
    isCustom,
    saving,
    validationError,
    confirmDelete,
    confirmClose,
    handleSaveCustom,
    requestClose,
  ]);

  const specimenSrcDoc = useMemo(() => {
    if (!item) return '';
    if (isCustom && bundle) {
      return wrapDesignSystemSpecimenSrcDoc(
        buildCustomSpecimenHtml({
          name: draftForm?.name.trim() || item.name,
          category: draftForm?.category.trim() || item.category,
          description: draftForm?.description ?? item.description,
          tokensCss: [draftTokensCss || bundle.tokensCss, workspaceFontFaceCss]
            .filter(Boolean)
            .join('\n'),
          locale,
        })
      );
    }
    const fallbackHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${(bundle?.tokensCss || '').replace(/<\/style/gi, '<\\/style')} body{font-family:var(--font-body, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif);background:var(--bg,#fcfbf9);color:var(--fg,#181715);padding:32px;line-height:1.6;} h2{font-family:var(--font-display, inherit);line-height:1.35;letter-spacing:0;margin:0;} .box{padding:24px;border-radius:var(--radius-md,10px);border:1px solid var(--border,rgba(24,23,21,0.1));background:var(--surface,#faf9f6);}</style></head><body><div class="box"><h2>${escapeHtml(item.name)}</h2><p style="margin-top:8px;color:var(--muted,#68665f)">${escapeHtml(locale === 'en' ? t(item.description) : item.description)}</p></div></body></html>`;
    return wrapDesignSystemSpecimenSrcDoc(bundle?.componentsHtml || fallbackHtml);
  }, [
    item,
    isCustom,
    bundle,
    draftForm?.name,
    draftForm?.category,
    draftForm?.description,
    draftTokensCss,
    workspaceFontFaceCss,
    locale,
    t,
  ]);

  const switchTab = useCallback(
    (nextTab: DesignSystemModalTab) => {
      if (nextTab === 'edit' && isCustom && item) {
        setEditIframeSeedDoc(
          wrapDesignSystemSpecimenSrcDoc(
            buildCustomSpecimenHtml({
              name: draftForm?.name.trim() || item.name,
              category: draftForm?.category.trim() || item.category,
              description: draftForm?.description ?? item.description,
              tokensCss: draftTokensCss || bundle?.tokensCss || '',
              locale,
            })
          )
        );
      }
      setTab(nextTab);
    },
    [
      isCustom,
      item,
      draftForm?.name,
      draftForm?.category,
      draftForm?.description,
      draftTokensCss,
      bundle?.tokensCss,
      locale,
    ]
  );

  useEffect(() => {
    if (!open) return;
    const onSpecimenMsg = (ev: MessageEvent) => {
      const d = ev.data as { type?: string; tab?: string } | null;
      if (!d || d.type !== 'HIDESIGN_SPECIMEN_SWITCH_TAB') return;
      if (d.tab === 'tokens' || d.tab === 'design-md') {
        switchTab(d.tab);
      }
    };
    window.addEventListener('message', onSpecimenMsg);
    return () => window.removeEventListener('message', onSpecimenMsg);
  }, [open, switchTab]);

  if (!open || !item) return null;

  const updateVisualForm = (
    updater: (prev: StructuredDesignSystemTokens) => StructuredDesignSystemTokens
  ) => {
    if (!draftForm || !savedForm || !bundle) return;
    const nextForm = updater(draftForm);
    // Patch cleanly from immutable base (tokensCssBase + tokensFormBase) so typing partial hex
    // values or dragging color pickers never accumulates corrupt intermediate CSS/Markdown diffs.
    const cssBase = tokensCssBase || bundle.tokensCss;
    const formBase = tokensFormBase || savedForm;
    const cssSynced = applyStructuredTokensToDrafts({
      slug: item.slug,
      prev: formBase,
      next: nextForm,
      existingTokensCss: cssBase,
      existingDesignMd: bundle.designMd,
      syncDesignMd: false,
    });
    setDraftForm(nextForm);
    setDraftTokensCss(cssSynced.tokensCss);
    if (!designMdTouched) {
      const mdSynced = applyStructuredTokensToDrafts({
        slug: item.slug,
        prev: savedForm,
        next: nextForm,
        existingTokensCss: cssBase,
        existingDesignMd: bundle.designMd,
        syncDesignMd: true,
      });
      setDraftDesignMd(mdSynced.designMd);
    }
    setActionError(null);
  };

  const handleTokensCssTextChange = (nextCss: string) => {
    setDraftTokensCss(nextCss);
    setTokensCssBase(nextCss);
    setTokensCssTouched(true);
    setActionError(null);
    if (draftForm) {
      const reparsed = extractStructuredTokensFromBundle(
        {
          name: draftForm.name,
          category: draftForm.category,
          description: draftForm.description,
          swatch: item.swatch,
        },
        nextCss,
        draftDesignMd
      );
      const nextForm: StructuredDesignSystemTokens = {
        ...reparsed,
        name: draftForm.name,
        category: draftForm.category,
        description: draftForm.description,
      };
      setDraftForm(nextForm);
      setTokensFormBase(nextForm);
      setCustomDisplayFontOpen(
        matchFontPresetId(nextForm.fontDisplay, DESIGN_SYSTEM_DISPLAY_FONT_PRESETS) === '__custom__'
      );
      setCustomBodyFontOpen(
        matchFontPresetId(nextForm.fontBody, DESIGN_SYSTEM_BODY_FONT_PRESETS) === '__custom__'
      );
      if (
        !designMdTouched &&
        bundle &&
        savedForm &&
        FALLBACK_DESIGN_MD_HEADER_RE.test(bundle.designMd)
      ) {
        const mdSynced = applyStructuredTokensToDrafts({
          slug: item.slug,
          prev: savedForm,
          next: nextForm,
          existingTokensCss: nextCss,
          existingDesignMd: bundle.designMd,
          syncDesignMd: true,
        });
        setDraftDesignMd(mdSynced.designMd);
      }
    }
  };

  const handleDiscardEdits = () => {
    if (!bundle || !savedForm) return;
    setDraftForm(savedForm);
    setTokensFormBase(savedForm);
    setTokensCssBase(bundle.tokensCss);
    setDraftDesignMd(bundle.designMd);
    setDraftTokensCss(bundle.tokensCss);
    setDesignMdTouched(false);
    setTokensCssTouched(false);
    setCustomDisplayFontOpen(
      matchFontPresetId(savedForm.fontDisplay, DESIGN_SYSTEM_DISPLAY_FONT_PRESETS) === '__custom__'
    );
    setCustomBodyFontOpen(
      matchFontPresetId(savedForm.fontBody, DESIGN_SYSTEM_BODY_FONT_PRESETS) === '__custom__'
    );
    setConfirmClose(false);
    setActionError(null);
  };

  const handleDuplicate = async () => {
    if (duplicating || saving) return;
    setDuplicating(true);
    setActionError(null);
    try {
      const body: Record<string, unknown> = {
        cloneFromSlug: item.slug,
      };
      if (isCustom && isDirty && draftForm) {
        const trimmedName = draftForm.name.trim();
        if (trimmedName && trimmedName !== (savedForm?.name.trim() || item.name.trim())) {
          body.name = trimmedName;
        }
        body.category = draftForm.category.trim() || undefined;
        body.description = draftForm.description.trim();
        body.tokensCss = draftTokensCss;
        body.designMd = draftDesignMd;
      }
      const res = await fetch('/api/assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => null)) as {
        designSystem?: DesignSystemCatalogItem;
        catalog?: AssetCatalog;
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setActionError('请先登录工作空间后再复制设计规范');
        return;
      }
      if (!res.ok || !json?.designSystem) {
        setActionError(json?.error || `复制失败 (HTTP ${res.status})`);
        return;
      }
      onDuplicated?.(json.designSystem, json.catalog);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '网络异常，复制失败');
    } finally {
      setDuplicating(false);
    }
  };

  const handleDeleteCustom = async () => {
    if (!isCustom) return;
    setActionError(null);
    try {
      const res = await fetch(`/api/assets?slug=${encodeURIComponent(item.slug)}`, {
        method: 'DELETE',
      });
      const json = (await res.json().catch(() => null)) as {
        catalog?: AssetCatalog;
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setActionError('请先登录工作空间后再删除设计规范');
        setConfirmDelete(false);
        return;
      }
      if (!res.ok) {
        setActionError(json?.error || `删除失败 (HTTP ${res.status})`);
        setConfirmDelete(false);
        return;
      }
      onDeleted?.(item.slug, json?.catalog);
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '网络异常，删除失败');
      setConfirmDelete(false);
    }
  };

  const handlePrimaryApply = async () => {
    if (isCustom && isDirty) {
      const saved = await handleSaveCustom();
      if (!saved) return;
      onApply(saved);
      onClose();
      return;
    }
    onApply(item);
    onClose();
  };

  const copyContent = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!mountedRef.current) return;
    if (ok) {
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 1500);
    } else {
      setCopied(false);
      setActionError('当前浏览器环境限制自动写入剪贴板，请手动选中文本复制');
    }
  };

  const handleExportPackage = () => {
    if (!item || !bundle) return;
    const hasLinkedAssets = Boolean(
      item.linkedResources && Object.values(item.linkedResources).some(Boolean)
    );
    if (hasLinkedAssets && !isDirty && typeof window !== 'undefined') {
      const a = document.createElement('a');
      a.href = `/api/assets?export=${encodeURIComponent(item.slug)}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    const pkg = buildDesignSystemExportPackage({
      item: {
        ...item,
        name: isCustom && draftForm ? draftForm.name.trim() || item.name : item.name,
        category: isCustom && draftForm ? draftForm.category.trim() || item.category : item.category,
        description: isCustom && draftForm ? draftForm.description : item.description,
        swatch: headerSwatch,
        linkedResources: isCustom ? draftLinkedResources : item.linkedResources,
      },
      tokensCss: isCustom ? draftTokensCss || bundle.tokensCss : bundle.tokensCss,
      designMd: isCustom ? draftDesignMd || bundle.designMd : bundle.designMd,
    });
    const blob = new Blob([JSON.stringify(pkg, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = item.slug.replace(/[^a-zA-Z0-9._-]/g, '_') || 'design-system';
    a.download = `${safeName}.hidesign-ds.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleExportDtcgTokens = () => {
    if (!item || !bundle) return;
    const dtcgJson = buildW3cDtcgTokensJson({
      tokensCss: isCustom ? draftTokensCss || bundle.tokensCss : bundle.tokensCss,
      designSystemSlug: item.slug,
      designSystemName: isCustom && draftForm ? draftForm.name.trim() || item.name : item.name,
    });
    const blob = new Blob([dtcgJson], {
      type: 'application/design-tokens+json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = item.slug.replace(/[^a-zA-Z0-9._-]/g, '_') || 'design-system';
    a.download = `${safeName}.tokens.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const sourceType = getDesignSystemSourceType(item);
  const sourceBadge = getDesignSystemSourceBadgeLabel(item, locale);
  const sourceHost = extractSourceDisplayHost(item.source?.url);

  const headerName = isCustom && draftForm ? draftForm.name.trim() || item.name : item.name;
  const headerCategory =
    isCustom && draftForm ? draftForm.category.trim() || item.category : item.category;
  const headerDesc = isCustom && draftForm ? draftForm.description : item.description;
  const headerSwatch =
    isCustom && draftForm
      ? {
          accent: isValidCssColorInput(draftForm.accentColor)
            ? draftForm.accentColor
            : item.swatch.accent,
          bg: isValidCssColorInput(draftForm.bgColor) ? draftForm.bgColor : item.swatch.bg,
          ink: isValidCssColorInput(draftForm.inkColor) ? draftForm.inkColor : item.swatch.ink,
        }
      : item.swatch;

  const textContrastRatio =
    isCustom &&
    draftForm &&
    isValidCssColorInput(draftForm.bgColor) &&
    isValidCssColorInput(draftForm.inkColor)
      ? computeContrastRatio(draftForm.bgColor, draftForm.inkColor)
      : null;

  const displayPresetId = draftForm
    ? customDisplayFontOpen
      ? '__custom__'
      : matchFontPresetId(draftForm.fontDisplay, DESIGN_SYSTEM_DISPLAY_FONT_PRESETS)
    : 'cjk-sans';
  const bodyPresetId = draftForm
    ? customBodyFontOpen
      ? '__custom__'
      : matchFontPresetId(draftForm.fontBody, DESIGN_SYSTEM_BODY_FONT_PRESETS)
    : 'cjk-sans';

  const tabs: Array<{ id: DesignSystemModalTab; label: string; icon: React.ReactNode }> = canEditCustom
    ? [
        { id: 'specimen', label: '组件预览', icon: <LayoutGrid className="h-3.5 w-3.5" /> },
        { id: 'edit', label: '编辑配置', icon: <SlidersHorizontal className="h-3.5 w-3.5" /> },
        { id: 'design-md', label: 'DESIGN.md', icon: <FileText className="h-3.5 w-3.5" /> },
        { id: 'tokens', label: 'tokens.css', icon: <Code2 className="h-3.5 w-3.5" /> },
      ]
    : [
        { id: 'specimen', label: '组件预览', icon: <LayoutGrid className="h-3.5 w-3.5" /> },
        { id: 'design-md', label: 'DESIGN.md', icon: <FileText className="h-3.5 w-3.5" /> },
        { id: 'tokens', label: 'tokens.css', icon: <Code2 className="h-3.5 w-3.5" /> },
      ];

  const resolvedApplyLabel =
    isCustom && isDirty
      ? actionLabel.includes('选中')
        ? '保存并选中'
        : '保存并应用'
      : actionLabel;

  return localizeNode(
    <div
      className="od-safe-modal-overlay fixed inset-0 z-50 grid place-items-center bg-black/35 p-3 sm:p-4"
      onClick={requestClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${item.name} 设计规范预览`}
        onClick={(e) => e.stopPropagation()}
        className="od-modal-max-h flex h-[88vh] max-h-[calc(100vh-24px)] w-full max-w-6xl flex-col overflow-hidden rounded-[10px] border border-black/[0.12] bg-white shadow-[0_18px_48px_rgba(24,23,21,0.16)]"
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-black/[0.06] px-4 py-3 sm:flex-nowrap sm:gap-3 sm:px-5 sm:py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex shrink-0 items-center gap-1">
              <span
                className="h-3.5 w-3.5 rounded-full border border-black/10"
                style={{ background: headerSwatch.accent }}
              />
              <span
                className="h-3.5 w-3.5 rounded-full border border-black/10"
                style={{ background: headerSwatch.bg }}
              />
              <span
                className="h-3.5 w-3.5 rounded-full border border-black/10"
                style={{ background: headerSwatch.ink }}
              />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap sm:gap-2">
                <h2 className="truncate text-[14.5px] font-medium text-[#181715]">
                  <RawText>{headerName}</RawText>
                </h2>
                <span className="shrink-0 rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10.5px] text-[#68665f]">
                  <RawText>{t(headerCategory)}</RawText>
                </span>
                {isCustom && (
                  <span className="shrink-0 whitespace-nowrap rounded bg-[#181715] px-1.5 py-0.5 text-[10px] text-white">
                    {sourceType === 'url-extract' || sourceType === 'import' || sourceType === 'subscription'
                      ? `${sourceBadge} · ${t(canWriteDesignSystem ? '可编辑' : '只读')}`
                      : canWriteDesignSystem
                        ? '自定义 · 可编辑'
                        : '自定义 · 只读'}
                  </span>
                )}
                {isDirty && (
                  <span className="shrink-0 whitespace-nowrap rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                    未保存
                  </span>
                )}
                {!isDirty && justSaved && (
                  <span className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                    <Check className="h-2.5 w-2.5" /> 已保存
                  </span>
                )}
              </div>
              {headerDesc && (
                <p className="truncate text-[12px] text-[#8a8880]">
                  <RawText>{localizeDesignSystemDescription(headerDesc, locale)}</RawText>
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:flex-nowrap sm:gap-2">
            {!confirmDelete && (
              <>
                <button
                  type="button"
                  disabled={!bundle}
                  onClick={handleExportDtcgTokens}
                  title="导出标准 W3C DTCG 设计变量文件 (.tokens.json)"
                  className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] border border-black/[0.1] px-2.5 text-[12px] text-[#3d3c37] transition hover:border-black/[0.25] hover:text-[#181715] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">.tokens.json</span>
                </button>
                <button
                  type="button"
                  disabled={!bundle}
                  onClick={handleExportPackage}
                  title="导出为可分享、可重新导入或订阅的 HiDesign 规范包 (.json)"
                  className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] border border-black/[0.1] px-2.5 text-[12px] text-[#3d3c37] transition hover:border-black/[0.25] hover:text-[#181715] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">导出规范包</span>
                </button>
              </>
            )}
            {canEditCustom && tab !== 'edit' && !confirmDelete && (
              <button
                type="button"
                onClick={() => switchTab('edit')}
                className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] border border-black/[0.12] bg-[#faf9f6] px-2.5 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-white"
              >
                <Pencil className="h-3 w-3" /> 编辑规范
              </button>
            )}
            {canWriteDesignSystem && onDuplicated && !confirmDelete && (
              <button
                type="button"
                disabled={duplicating || saving}
                onClick={() => void handleDuplicate()}
                title={isCustom ? '复制为新的自建规范副本' : '基于此内置规范创建可编辑的自建副本'}
                className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] border border-black/[0.1] px-2.5 text-[12px] text-[#3d3c37] transition hover:border-black/[0.25] hover:text-[#181715] disabled:opacity-45"
              >
                {duplicating ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{isCustom ? '复制副本' : '复制并自定义'}</span>
              </button>
            )}
            {canEditCustom && !confirmDelete && (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] border border-black/[0.1] px-2.5 text-[12px] text-[#68665f] transition hover:border-red-300 hover:text-red-600"
              >
                <Trash2 className="h-3.5 w-3.5" /> 删除
              </button>
            )}
            {canEditCustom && confirmDelete && (
              <div className="flex items-center gap-1 rounded-[7px] border border-red-200 bg-red-50 px-2 py-1 text-[11.5px]">
                <span className="text-red-700">确认删除？</span>
                <button
                  type="button"
                  onClick={() => void handleDeleteCustom()}
                  className="rounded bg-red-600 px-2 py-0.5 text-[11px] font-medium text-white"
                >
                  确定
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="px-1 text-[#68665f]"
                >
                  取消
                </button>
              </div>
            )}
            {canApply && (
              <button
                type="button"
                disabled={saving || duplicating || Boolean(canEditCustom && isDirty && validationError)}
                onClick={() => void handlePrimaryApply()}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] bg-[#181715] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-45"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                <span>{resolvedApplyLabel}</span>
              </button>
            )}
            <button
              type="button"
              onClick={requestClose}
              aria-label="关闭弹窗"
              className="rounded-[6px] p-1.5 text-[#8a8880] hover:bg-black/[0.04] hover:text-[#181715]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Provenance Strip for URL-Extracted / Imported / Subscribed Design Systems */}
        {(sourceType === 'url-extract' || sourceType === 'import' || sourceType === 'subscription') && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-[#fcfbf9] px-4 py-1.5 text-[11.5px] text-[#68665f] sm:px-5">
            <div className="flex min-w-0 items-center gap-1.5">
              {sourceType === 'url-extract' ? (
                <Globe className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
              ) : sourceType === 'subscription' ? (
                <Rss className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
              ) : (
                <Upload className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
              )}
              <span className="truncate">
                {sourceType === 'url-extract' && sourceHost
                  ? `提炼自网站：${sourceHost}`
                  : sourceType === 'subscription'
                    ? `来自订阅源：${item.source?.subscriptionName || sourceHost || '远程订阅'}`
                    : `导入来源：${item.source?.format || '外部规范'}${sourceHost ? `（${sourceHost}）` : ''}`}
              </span>
            </div>
            {item.source?.url && /^https?:\/\//i.test(item.source.url) && (
              <a
                href={item.source.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[#57554e] hover:text-[#181715] hover:underline"
              >
                <span>查看源地址</span>
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        )}

        {/* Unsaved Changes Confirmation Banner */}
        {confirmClose && isDirty && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-5 py-2 text-[12px] text-amber-900">
            <span>当前规范有未保存的修改，是否先保存再关闭？</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={saving || Boolean(validationError)}
                onClick={async () => {
                  const saved = await handleSaveCustom();
                  if (saved) onClose();
                }}
                className="rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-45"
              >
                保存并关闭
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmClose(false);
                  onClose();
                }}
                className="rounded-[6px] border border-amber-300 bg-white px-2.5 py-1 text-[11.5px] text-amber-900 hover:bg-amber-100/60"
              >
                放弃修改
              </button>
              <button
                type="button"
                onClick={() => setConfirmClose(false)}
                className="rounded-[6px] border border-transparent px-2 py-1 text-[11.5px] text-[#68665f] hover:text-[#181715]"
              >
                继续编辑
              </button>
            </div>
          </div>
        )}

        {/* Sub-Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-4 py-2 sm:px-5">
          <div className="flex flex-wrap items-center gap-1">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => switchTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-[6px] border px-3 py-[3px] text-[12px] transition ${
                  tab === t.id
                    ? 'border-black/[0.08] bg-white font-medium text-[#181715] shadow-[0_1px_2px_rgba(24,23,21,0.06)]'
                    : 'border-transparent text-[#68665f] hover:text-[#181715]'
                }`}
              >
                {t.icon}
                <span>{t.label}</span>
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            {canWriteDesignSystem && !isCustom && tab !== 'specimen' && onDuplicated && (
              <span className="hidden text-[11px] text-[#8a8880] sm:inline">
                内置规范为只读，可点右上角「复制并自定义」编辑
              </span>
            )}
            {canEditCustom && isDirty && (
              <>
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleDiscardEdits}
                  className="inline-flex items-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2.5 py-1 text-[11.5px] text-[#57554e] hover:border-black/[0.25] hover:text-[#181715] disabled:opacity-45"
                >
                  <RotateCcw className="h-3 w-3" /> 还原
                </button>
                <button
                  type="button"
                  disabled={saving || Boolean(validationError)}
                  onClick={() => void handleSaveCustom()}
                  title="保存修改 (⌘S)"
                  className="inline-flex items-center gap-1 rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-45"
                >
                  {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                  <span>{saving ? '保存中...' : '保存修改 (⌘S)'}</span>
                </button>
              </>
            )}
            {(tab === 'design-md' || tab === 'tokens') && bundle && (
              <button
                type="button"
                onClick={() =>
                  void copyContent(tab === 'design-md' ? draftDesignMd : draftTokensCss)
                }
                className="inline-flex items-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2.5 py-1 text-[11.5px] text-[#3d3c37] hover:border-black/[0.25]"
              >
                {copied ? <Check className="h-3 w-3 text-[#15803d]" /> : <Copy className="h-3 w-3" />}
                {copied ? '已复制' : '复制全文'}
              </button>
            )}
          </div>
        </div>

        {/* Error Banner */}
        {(actionError || (isCustom && isDirty && validationError)) && (
          <div className="flex items-center justify-between border-b border-red-200 bg-red-50 px-5 py-2 text-[12px] text-red-700">
            <span>{t(actionError || validationError || '')}</span>
            {actionError && (
              <button
                type="button"
                onClick={() => setActionError(null)}
                className="text-red-500 hover:text-red-800"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}

        {/* Body */}
        <div className="relative flex-1 min-h-0 bg-[#f4f3ef]">
          {loading ? (
            <div className="grid h-full place-items-center text-[13px] text-[#8a8880]">
              加载中...
            </div>
          ) : tab === 'specimen' ? (
            <iframe
              key={`${item.slug}-${bundleRev}`}
              title={`${item.name}-specimen`}
              srcDoc={specimenSrcDoc}
              sandbox="allow-scripts"
              className={`h-full w-full border-0 ${isDarkHexColor(item.swatch.bg) ? 'od-proto-surface-dark' : 'od-proto-surface-light'}`}
            />
          ) : tab === 'edit' && isCustom && draftForm ? (
            <div className="flex h-full min-h-0 flex-col overflow-y-auto lg:grid lg:grid-cols-[minmax(350px,430px)_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)] lg:overflow-hidden">
              {/* Left: Structured Visual Editor Controls */}
              <div className="thin-scroll space-y-5 border-b border-black/[0.06] bg-white p-5 lg:min-h-0 lg:overflow-y-auto lg:border-r lg:border-b-0">
                {/* 1. Basic Metadata */}
                <section className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[12px] font-medium text-[#181715]">基础信息</h3>
                    <InfoTip
                      size="xs"
                      align="end"
                      label="联动说明"
                      content="修改配色、圆角或字体会实时同步 tokens.css 与右侧预览，并自动保留手写的额外 CSS 变量。"
                    />
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-[#57554e]">规范名称 *</span>
                      <input
                        value={draftForm.name}
                        maxLength={48}
                        onChange={(e) =>
                          updateVisualForm((prev) => ({ ...prev, name: e.target.value }))
                        }
                        placeholder="例如：青瓷文档"
                        className={`w-full rounded-[7px] border bg-[#faf9f6] px-2.5 py-1.5 text-[12px] text-[#181715] outline-none focus:bg-white ${
                          draftForm.name.trim()
                            ? 'border-black/[0.1] focus:border-black/[0.3]'
                            : 'border-red-300 bg-red-50/40 focus:border-red-400'
                        }`}
                      />
                    </label>
                    <div className="space-y-1">
                      <span className="text-[11px] font-medium text-[#57554e]">分类标签</span>
                      <DesignSystemCategoryField
                        compact
                        value={draftForm.category}
                        onChange={(category) =>
                          updateVisualForm((prev) => ({ ...prev, category }))
                        }
                      />
                    </div>
                  </div>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[#57554e]">风格描述 / 品牌调性</span>
                    <textarea
                      rows={2}
                      maxLength={240}
                      value={draftForm.description}
                      onChange={(e) =>
                        updateVisualForm((prev) => ({ ...prev, description: e.target.value }))
                      }
                      placeholder="描述色彩比例、留白节奏、字体与交互质感..."
                      className="w-full resize-none rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] text-[#181715] outline-none focus:border-black/[0.3] focus:bg-white"
                    />
                  </label>
                </section>

                {/* 2. Mood & Radius */}
                <section className="space-y-3 border-t border-black/[0.06] pt-4">
                  <h3 className="text-[12px] font-medium text-[#181715]">气质与几何</h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-[#57554e]">气质风格</span>
                      <StudioSelect
                        size="md"
                        value={draftForm.styleMood}
                        onChange={(e) => {
                          const nextMood = e.target.value as DesignSystemStyleMood;
                          const nextApplied = applyMoodChangeToStructuredTokens(
                            draftForm,
                            nextMood
                          );
                          setCustomDisplayFontOpen(
                            matchFontPresetId(
                              nextApplied.fontDisplay,
                              DESIGN_SYSTEM_DISPLAY_FONT_PRESETS
                            ) === '__custom__'
                          );
                          setCustomBodyFontOpen(
                            matchFontPresetId(
                              nextApplied.fontBody,
                              DESIGN_SYSTEM_BODY_FONT_PRESETS
                            ) === '__custom__'
                          );
                          updateVisualForm(() => nextApplied);
                        }}
                        className="rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] transition focus-within:border-black/[0.3] focus-within:bg-white"
                      >
                        {DESIGN_SYSTEM_MOOD_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </StudioSelect>
                    </label>
                    <label className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-medium text-[#57554e]">标准圆角</span>
                        <span className="font-mono text-[11px] tabular-nums text-[#68665f]">
                          {draftForm.radiusPx}px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={24}
                        value={draftForm.radiusPx}
                        onChange={(e) =>
                          updateVisualForm((prev) => ({
                            ...prev,
                            radiusPx: Number(e.target.value),
                          }))
                        }
                        className="mt-2 w-full accent-[#181715]"
                      />
                    </label>
                  </div>
                </section>

                {/* 3. Color Palette */}
                <section className="space-y-3 border-t border-black/[0.06] pt-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[12px] font-medium text-[#181715]">色彩系统</h3>
                    {textContrastRatio !== null && textContrastRatio < 4.5 && (
                      <span className="inline-flex items-center gap-1 rounded bg-amber-50 px-1.5 py-0.5 text-[10.5px] text-amber-800 ring-1 ring-amber-200">
                        <AlertTriangle className="h-3 w-3 shrink-0" />
                        <span>正文对比度偏低 ({textContrastRatio.toFixed(1)}:1)</span>
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <ColorFieldControl
                      label="强调色"
                      tokenHint="--accent"
                      value={draftForm.accentColor}
                      fallbackHex="#1d4ed8"
                      onChange={(accentColor) =>
                        updateVisualForm((prev) => ({ ...prev, accentColor }))
                      }
                    />
                    <ColorFieldControl
                      label="画布底色"
                      tokenHint="--bg"
                      value={draftForm.bgColor}
                      fallbackHex="#ffffff"
                      onChange={(bgColor) => updateVisualForm((prev) => ({ ...prev, bgColor }))}
                    />
                    <ColorFieldControl
                      label="表面卡片"
                      tokenHint="--surface"
                      value={draftForm.surfaceColor}
                      fallbackHex="#fafafa"
                      onChange={(surfaceColor) =>
                        updateVisualForm((prev) => ({ ...prev, surfaceColor }))
                      }
                    />
                    <ColorFieldControl
                      label="主文字"
                      tokenHint="--fg"
                      value={draftForm.inkColor}
                      fallbackHex="#171717"
                      onChange={(inkColor) => updateVisualForm((prev) => ({ ...prev, inkColor }))}
                    />
                    <ColorFieldControl
                      label="次级文字"
                      tokenHint="--muted"
                      value={draftForm.mutedColor}
                      fallbackHex="#5c5c5c"
                      onChange={(mutedColor) =>
                        updateVisualForm((prev) => ({ ...prev, mutedColor }))
                      }
                    />
                    <ColorFieldControl
                      label="分割线"
                      tokenHint="--border"
                      value={draftForm.borderColor}
                      fallbackHex={isDarkHexColor(draftForm.bgColor) ? '#333338' : '#e5e5e5'}
                      onChange={(borderColor) =>
                        updateVisualForm((prev) => ({ ...prev, borderColor }))
                      }
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-[#8a8880]">常用强调色：</span>
                    {COMMON_ACCENT_SWATCHES.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        onClick={() =>
                          updateVisualForm((prev) => ({ ...prev, accentColor: hex }))
                        }
                        title={hex}
                        className={`h-4 w-4 rounded-full border transition ${
                          draftForm.accentColor.toLowerCase() === hex
                            ? 'scale-110 border-[#181715] ring-2 ring-black/15'
                            : 'border-black/15 hover:scale-105'
                        }`}
                        style={{ background: hex }}
                      />
                    ))}
                  </div>
                </section>

                {/* 4. Typography */}
                <section className="space-y-3 border-t border-black/[0.06] pt-4">
                  <h3 className="text-[12px] font-medium text-[#181715]">字体栈</h3>
                  <div className="space-y-2.5">
                    <div className="space-y-1">
                      <span className="text-[11px] font-medium text-[#57554e]">标题字体 (--font-display)</span>
                      <StudioSelect
                        size="md"
                        value={
                          draftLinkedResources.fontDisplayUri &&
                          workspaceFonts.some((f) => f.uri === draftLinkedResources.fontDisplayUri)
                            ? `res:${draftLinkedResources.fontDisplayUri}`
                            : displayPresetId
                        }
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val.startsWith('res:')) {
                            const uri = val.slice(4);
                            const hit = workspaceFonts.find((f) => f.uri === uri);
                            const fam =
                              hit?.metaJson.kind === 'font' ? hit.metaJson.fontFamily : hit?.name;
                            if (fam) {
                              setCustomDisplayFontOpen(false);
                              setDraftLinkedResources((prev) => ({ ...prev, fontDisplayUri: uri }));
                              updateVisualForm((prev) => ({
                                ...prev,
                                fontDisplay: `"${fam}", "PingFang SC", sans-serif`,
                              }));
                            }
                            return;
                          }
                          setDraftLinkedResources((prev) => {
                            const next = { ...prev };
                            delete next.fontDisplayUri;
                            return next;
                          });
                          if (val === '__custom__') {
                            setCustomDisplayFontOpen(true);
                            return;
                          }
                          const found = DESIGN_SYSTEM_DISPLAY_FONT_PRESETS.find(
                            (p) => p.id === val
                          );
                          if (found) {
                            setCustomDisplayFontOpen(false);
                            updateVisualForm((prev) => ({ ...prev, fontDisplay: found.stack }));
                          }
                        }}
                        className="rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] transition focus-within:border-black/[0.3] focus-within:bg-white"
                      >
                        {workspaceFonts.length > 0 && (
                          <optgroup label="空间资源库字体">
                            {workspaceFonts.map((f) => {
                              const fam =
                                f.metaJson.kind === 'font' ? f.metaJson.fontFamily : f.name;
                              return (
                                <option key={f.id} value={`res:${f.uri}`}>
                                  {f.name} ({fam})
                                </option>
                              );
                            })}
                          </optgroup>
                        )}
                        {DESIGN_SYSTEM_DISPLAY_FONT_PRESETS.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                        <option value="__custom__">自定义字体栈...</option>
                      </StudioSelect>
                      {displayPresetId === '__custom__' && (
                        <input
                          value={draftForm.fontDisplay}
                          onChange={(e) =>
                            updateVisualForm((prev) => ({ ...prev, fontDisplay: e.target.value }))
                          }
                          placeholder='例如："Inter", "PingFang SC", sans-serif'
                          spellCheck={false}
                          className="w-full rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1 font-mono text-[10.5px] text-[#3d3c37] outline-none focus:border-black/[0.3] focus:bg-white"
                        />
                      )}
                    </div>

                    <div className="space-y-1">
                      <span className="text-[11px] font-medium text-[#57554e]">正文字体 (--font-body)</span>
                      <StudioSelect
                        size="md"
                        value={
                          draftLinkedResources.fontBodyUri &&
                          workspaceFonts.some((f) => f.uri === draftLinkedResources.fontBodyUri)
                            ? `res:${draftLinkedResources.fontBodyUri}`
                            : bodyPresetId
                        }
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val.startsWith('res:')) {
                            const uri = val.slice(4);
                            const hit = workspaceFonts.find((f) => f.uri === uri);
                            const fam =
                              hit?.metaJson.kind === 'font' ? hit.metaJson.fontFamily : hit?.name;
                            if (fam) {
                              setCustomBodyFontOpen(false);
                              setDraftLinkedResources((prev) => ({ ...prev, fontBodyUri: uri }));
                              updateVisualForm((prev) => ({
                                ...prev,
                                fontBody: `"${fam}", "PingFang SC", -apple-system, sans-serif`,
                              }));
                            }
                            return;
                          }
                          setDraftLinkedResources((prev) => {
                            const next = { ...prev };
                            delete next.fontBodyUri;
                            return next;
                          });
                          if (val === '__custom__') {
                            setCustomBodyFontOpen(true);
                            return;
                          }
                          const found = DESIGN_SYSTEM_BODY_FONT_PRESETS.find(
                            (p) => p.id === val
                          );
                          if (found) {
                            setCustomBodyFontOpen(false);
                            updateVisualForm((prev) => ({ ...prev, fontBody: found.stack }));
                          }
                        }}
                        className="rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] transition focus-within:border-black/[0.3] focus-within:bg-white"
                      >
                        {workspaceFonts.length > 0 && (
                          <optgroup label="空间资源库字体">
                            {workspaceFonts.map((f) => {
                              const fam =
                                f.metaJson.kind === 'font' ? f.metaJson.fontFamily : f.name;
                              return (
                                <option key={f.id} value={`res:${f.uri}`}>
                                  {f.name} ({fam})
                                </option>
                              );
                            })}
                          </optgroup>
                        )}
                        {DESIGN_SYSTEM_BODY_FONT_PRESETS.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                        <option value="__custom__">自定义字体栈...</option>
                      </StudioSelect>
                      {bodyPresetId === '__custom__' && (
                        <input
                          value={draftForm.fontBody}
                          onChange={(e) =>
                            updateVisualForm((prev) => ({ ...prev, fontBody: e.target.value }))
                          }
                          placeholder='例如："PingFang SC", -apple-system, sans-serif'
                          spellCheck={false}
                          className="w-full rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1 font-mono text-[10.5px] text-[#3d3c37] outline-none focus:border-black/[0.3] focus:bg-white"
                        />
                      )}
                    </div>
                    {workspaceLogos.length > 0 && (
                      <div className="space-y-1">
                        <span className="text-[11px] font-medium text-[#57554e]">关联品牌 Logo</span>
                        <StudioSelect
                          size="md"
                          value={draftLinkedResources.logoUri || ''}
                          onChange={(e) =>
                            setDraftLinkedResources((prev) => ({
                              ...prev,
                              logoUri: e.target.value || undefined,
                            }))
                          }
                          className="rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px]"
                        >
                          <option value="">不绑定专属 Logo</option>
                          {workspaceLogos.map((lg) => (
                            <option key={lg.id} value={lg.uri}>
                              {lg.name} ({lg.uri})
                            </option>
                          ))}
                        </StudioSelect>
                      </div>
                    )}
                  </div>
                </section>
              </div>

              {/* Right: Zero-Flicker Live Preview Pane */}
              <div className="flex h-[420px] shrink-0 flex-col bg-[#f4f3ef] lg:h-full lg:min-h-0">
                <div className="flex h-9 shrink-0 items-center justify-between border-b border-black/[0.06] bg-[#faf9f6] px-3.5 text-[11.5px] text-[#68665f]">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-[#181715]">实时预览</span>
                    <span className="hidden font-mono text-[10.5px] text-[#8a8880] sm:inline">
                      {draftForm.accentColor} · {draftForm.radiusPx}px
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setPreviewNarrow(false)}
                      title="宽屏预览"
                      className={`rounded-[5px] border p-[3px] transition ${
                        !previewNarrow
                          ? 'border-black/[0.08] bg-white text-[#181715] shadow-[0_1px_2px_rgba(24,23,21,0.06)]'
                          : 'border-transparent text-[#8a8880] hover:text-[#181715]'
                      }`}
                    >
                      <Monitor className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setPreviewNarrow(true)}
                      title="窄屏预览"
                      className={`rounded-[5px] border p-[3px] transition ${
                        previewNarrow
                          ? 'border-black/[0.08] bg-white text-[#181715] shadow-[0_1px_2px_rgba(24,23,21,0.06)]'
                          : 'border-transparent text-[#8a8880] hover:text-[#181715]'
                      }`}
                    >
                      <Smartphone className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="flex flex-1 min-h-0 justify-center overflow-hidden p-3">
                  <div
                    className={`h-full overflow-hidden rounded-[8px] border border-black/[0.08] ${
                      isDarkHexColor(draftForm.bgColor || item.swatch.bg)
                        ? 'od-proto-surface-dark'
                        : 'od-proto-surface-light'
                    } shadow-[0_1px_3px_rgba(24,23,21,0.05)] transition-[width] duration-150 ${
                      previewNarrow ? 'w-[390px] max-w-full' : 'w-full'
                    }`}
                  >
                    <iframe
                      ref={liveIframeRef}
                      key={`${item.slug}-${editIframeKeyRev}-edit`}
                      title={`${item.name}-live-preview`}
                      srcDoc={editIframeSeedDoc || specimenSrcDoc}
                      sandbox="allow-scripts"
                      onLoad={postLiveSpecimenUpdate}
                      className={`h-full w-full border-0 ${
                        isDarkHexColor(draftForm.bgColor || item.swatch.bg)
                          ? 'od-proto-surface-dark'
                          : 'od-proto-surface-light'
                      }`}
                    />
                  </div>
                </div>
              </div>
            </div>
          ) : tab === 'design-md' ? (
            canEditCustom ? (
              <textarea
                value={draftDesignMd}
                onChange={(e) => {
                  setDraftDesignMd(e.target.value);
                  setDesignMdTouched(true);
                }}
                spellCheck={false}
                className="thin-scroll h-full w-full resize-none bg-white p-6 font-mono text-[12px] leading-relaxed text-[#2e2c29] outline-none"
              />
            ) : (
              <pre className="thin-scroll h-full overflow-auto bg-white p-6 font-mono text-[12px] leading-relaxed text-[#2e2c29] whitespace-pre-wrap">
                {bundle?.designMd || t('暂无 DESIGN.md')}
              </pre>
            )
          ) : canEditCustom ? (
            <textarea
              data-studio-dark-zone="true"
              value={draftTokensCss}
              onChange={(e) => handleTokensCssTextChange(e.target.value)}
              spellCheck={false}
              className="thin-scroll h-full w-full resize-none bg-[#181715] p-6 font-mono text-[11.5px] leading-relaxed text-[#e7e5df] outline-none"
            />
          ) : (
            <pre
              data-studio-dark-zone="true"
              className="thin-scroll h-full overflow-auto bg-[#181715] p-6 font-mono text-[11.5px] leading-relaxed text-[#e7e5df]"
            >
              <code>{bundle?.tokensCss || '/* No tokens.css */'}</code>
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};

function createInitialFormState(): StructuredDesignSystemTokens {
  const fonts = getDefaultFontsForMood('minimal');
  return {
    name: '',
    category: '品牌定制',
    description: '',
    styleMood: 'minimal',
    accentColor: '#1d4ed8',
    bgColor: '#ffffff',
    surfaceColor: '#fafafa',
    inkColor: '#181715',
    mutedColor: '#5c5c5c',
    borderColor: 'rgba(0, 0, 0, 0.09)',
    radiusPx: 8,
    fontDisplay: fonts.fontDisplay,
    fontBody: fonts.fontBody,
  };
}

export const CreateDesignSystemModal: React.FC<{
  open: boolean;
  byok?: ByokProviderConfig;
  workspaceResources?: readonly WorkspaceResourceRecord[];
  onCreated: (item: DesignSystemCatalogItem, catalog?: AssetCatalog) => void;
  onRequireAuth?: () => void;
  onClose: () => void;
}> = ({ open, byok, workspaceResources = [], onCreated, onRequireAuth, onClose }) => {
  const { isEn, t, localizeNode } = useI18n();
  const [form, setForm] = useState<StructuredDesignSystemTokens>(createInitialFormState);
  const [linkedResources, setLinkedResources] = useState<DesignSystemLinkedResources>({});
  const [refImage, setRefImage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const createModalFonts = useMemo(
    () => workspaceResources.filter((r) => r.kind === 'font' && !r.deprecated && !r.projectId),
    [workspaceResources]
  );
  const createModalLogos = useMemo(
    () => workspaceResources.filter((r) => r.kind === 'vector' && !r.deprecated && !r.projectId),
    [workspaceResources]
  );
  const createModalFontFaceCss = useMemo(
    () => buildResourcesFontFaceCss(createModalFonts, (f) => `/api/resources/blob/${f.sha256}`),
    [createModalFonts]
  );

  useEffect(() => {
    if (!open) {
      setErr(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, submitting, onClose]);

  const colorValidationError = useMemo(() => {
    const checks: Array<[string, string]> = [
      ['强调色', form.accentColor],
      ['画布底色', form.bgColor],
      ['主文字', form.inkColor],
    ];
    for (const [label, val] of checks) {
      if (!isValidCssColorInput(val)) {
        return `${label}色值格式无效（支持 #RGB / #RRGGBB、rgb()/rgba()、hsl() 或 oklch()）`;
      }
    }
    return null;
  }, [form.accentColor, form.bgColor, form.inkColor]);

  if (!open) return null;

  const handleImageFile = (file: File | null) => {
    if (!file) return;
    setErr(null);
    void compressImageFileToDataUrl(file)
      .then((res) => setRefImage(res.dataUrl))
      .catch((e2) => setErr(e2 instanceof Error ? e2.message : '参考截图读取失败'));
  };

  const handleMoodChange = (nextMood: DesignSystemStyleMood) => {
    setForm((prev) => applyMoodChangeToStructuredTokens(prev, nextMood));
  };

  const handleBgChange = (nextBg: string) => {
    setForm((prev) => {
      if (!isValidCssColorInput(nextBg)) {
        return { ...prev, bgColor: nextBg };
      }
      const nextDark = isDarkHexColor(nextBg);
      const nextSurface = nextDark
        ? '#1c1c20'
        : nextBg.toLowerCase() === '#ffffff' || nextBg.toLowerCase() === '#fff'
          ? '#fafafa'
          : '#ffffff';
      const inkLower = prev.inkColor.trim().toLowerCase();
      const isDefaultLightInk = inkLower === '#181715' || inkLower === '#171717';
      const isDefaultDarkInk = inkLower === '#f4f4f5' || inkLower === '#ffffff';
      let nextInk = prev.inkColor;
      if (nextDark && isDefaultLightInk) nextInk = '#f4f4f5';
      else if (!nextDark && isDefaultDarkInk) nextInk = '#181715';
      return {
        ...prev,
        bgColor: nextBg,
        surfaceColor: nextSurface,
        inkColor: nextInk,
      };
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim() || submitting) return;
    if (colorValidationError) {
      setErr(colorValidationError);
      return;
    }
    setSubmitting(true);
    setErr(null);
    try {
      const res = await fetch('/api/assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          category: form.category.trim() || '品牌定制',
          description:
            form.description.trim() ||
            (isEn
              ? `${form.name.trim()} visual & component design system`
              : `${form.name.trim()} 视觉与组件设计规范`),
          accentColor: form.accentColor.trim(),
          bgColor: form.bgColor.trim(),
          surfaceColor: form.surfaceColor.trim(),
          inkColor: form.inkColor.trim(),
          radiusPx: form.radiusPx,
          styleMood: form.styleMood,
          fontDisplay: form.fontDisplay,
          fontBody: form.fontBody,
          ...(Object.values(linkedResources).some(Boolean) ? { linkedResources } : {}),
          referenceImageBase64: refImage || undefined,
          byok:
            byok && (byok.apiKey.trim() || isLocalCliProvider(byok.provider))
              ? byok
              : undefined,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        designSystem?: DesignSystemCatalogItem;
        catalog?: AssetCatalog;
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setErr('请先登录工作空间后再创建设计规范');
        return;
      }
      if (!res.ok || !json?.designSystem) {
        setErr(json?.error || `创建失败 (HTTP ${res.status})`);
        return;
      }
      onCreated(json.designSystem, json.catalog);
      setForm(createInitialFormState());
      setLinkedResources({});
      setRefImage(null);
      onClose();
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setSubmitting(false);
    }
  };

  const previewBg = isValidCssColorInput(form.bgColor) ? form.bgColor : '#ffffff';
  const previewDark = isDarkHexColor(previewBg);
  const previewSurface = isValidCssColorInput(form.surfaceColor)
    ? form.surfaceColor
    : previewDark
      ? '#1c1c20'
      : previewBg.toLowerCase() === '#ffffff' || previewBg.toLowerCase() === '#fff'
        ? '#fafafa'
        : '#ffffff';
  const previewInk = isValidCssColorInput(form.inkColor) ? form.inkColor : '#181715';
  const previewAccent = isValidCssColorInput(form.accentColor) ? form.accentColor : '#1d4ed8';
  const previewAccentOn = computeContrastOnColor(previewAccent);
  const previewContrast = computeContrastRatio(previewBg, previewInk);
  const accentValid = isValidCssColorInput(form.accentColor);
  const bgValid = isValidCssColorInput(form.bgColor);
  const inkValid = isValidCssColorInput(form.inkColor);

  return localizeNode(
    <div
      className="od-safe-modal-overlay fixed inset-0 z-50 grid place-items-center bg-black/35 p-4"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label="新建品牌设计规范"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
        className="od-modal-max-h thin-scroll max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-[10px] border border-black/[0.12] bg-white p-5 shadow-[0_18px_48px_rgba(24,23,21,0.16)]"
      >
        <div className="flex items-center justify-between border-b border-black/[0.06] pb-3">
          <div className="flex items-center gap-1.5 text-[14px] font-medium text-[#181715]">
            <SwatchBook className="h-4 w-4 text-[#57554e]" />
            <span>新建品牌设计规范</span>
            <InfoTip
              align="start"
              label="品牌规范说明"
              content="将生成包含 DESIGN.md、tokens.css 与组件预览页的完整规范；创建后可随时再次打开编辑配色、字体与文档。"
            />
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-3 text-[12px]">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="font-medium text-[#181715]">品牌 / 系统名称 *</span>
              <input
                required
                maxLength={48}
                value={form.name}
                onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                placeholder="例如：青瓷文档 / Northstar"
                className="w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
              />
            </label>
            <label className="space-y-1">
              <span className="font-medium text-[#181715]">气质风格</span>
              <StudioSelect
                size="md"
                value={form.styleMood}
                onChange={(e) => handleMoodChange(e.target.value as DesignSystemStyleMood)}
                className="rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 transition focus-within:border-black/[0.3] focus-within:bg-white"
              >
                {DESIGN_SYSTEM_MOOD_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </StudioSelect>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_140px]">
            <label className="block space-y-1">
              <span className="font-medium text-[#181715]">风格描述 / 品牌调性</span>
              <textarea
                rows={2}
                maxLength={240}
                value={form.description}
                onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
                placeholder="描述色彩、留白、字体与交互质感..."
                className="w-full resize-none rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
              />
            </label>
            <div className="space-y-1">
              <span className="font-medium text-[#181715]">分类标签</span>
              <DesignSystemCategoryField
                value={form.category}
                onChange={(category) => setForm((prev) => ({ ...prev, category }))}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">强调色</span>
              <div
                className={`flex items-center gap-1.5 rounded-[7px] border bg-[#faf9f6] px-2 py-1.5 focus-within:bg-white ${
                  accentValid
                    ? 'border-black/[0.1] focus-within:border-black/[0.3]'
                    : 'border-red-300 bg-red-50/40 focus-within:border-red-400'
                }`}
              >
                <input
                  type="color"
                  value={normalizeToHex6(form.accentColor, '#1d4ed8')}
                  onChange={(e) => setForm((prev) => ({ ...prev, accentColor: e.target.value }))}
                  className="h-4 w-4 shrink-0 cursor-pointer rounded-[4px]"
                />
                <input
                  type="text"
                  aria-label="强调色色值"
                  value={form.accentColor}
                  onChange={(e) => setForm((prev) => ({ ...prev, accentColor: e.target.value }))}
                  className="w-full min-w-0 bg-transparent font-mono text-[10.5px] text-[#181715] outline-none"
                />
              </div>
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">画布底色</span>
              <div
                className={`flex items-center gap-1.5 rounded-[7px] border bg-[#faf9f6] px-2 py-1.5 focus-within:bg-white ${
                  bgValid
                    ? 'border-black/[0.1] focus-within:border-black/[0.3]'
                    : 'border-red-300 bg-red-50/40 focus-within:border-red-400'
                }`}
              >
                <input
                  type="color"
                  value={normalizeToHex6(form.bgColor, '#ffffff')}
                  onChange={(e) => handleBgChange(e.target.value)}
                  className="h-4 w-4 shrink-0 cursor-pointer rounded-[4px]"
                />
                <input
                  type="text"
                  aria-label="画布底色色值"
                  value={form.bgColor}
                  onChange={(e) => handleBgChange(e.target.value)}
                  className="w-full min-w-0 bg-transparent font-mono text-[10.5px] text-[#181715] outline-none"
                />
              </div>
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">主文字</span>
              <div
                className={`flex items-center gap-1.5 rounded-[7px] border bg-[#faf9f6] px-2 py-1.5 focus-within:bg-white ${
                  inkValid
                    ? 'border-black/[0.1] focus-within:border-black/[0.3]'
                    : 'border-red-300 bg-red-50/40 focus-within:border-red-400'
                }`}
              >
                <input
                  type="color"
                  value={normalizeToHex6(form.inkColor, '#181715')}
                  onChange={(e) => setForm((prev) => ({ ...prev, inkColor: e.target.value }))}
                  className="h-4 w-4 shrink-0 cursor-pointer rounded-[4px]"
                />
                <input
                  type="text"
                  aria-label="主文字色值"
                  value={form.inkColor}
                  onChange={(e) => setForm((prev) => ({ ...prev, inkColor: e.target.value }))}
                  className="w-full min-w-0 bg-transparent font-mono text-[10.5px] text-[#181715] outline-none"
                />
              </div>
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">圆角 {form.radiusPx}px</span>
              <input
                type="range"
                min={0}
                max={24}
                value={form.radiusPx}
                onChange={(e) => setForm((prev) => ({ ...prev, radiusPx: Number(e.target.value) }))}
                className="mt-2.5 w-full accent-[#181715]"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-[#8a8880]">常用强调色：</span>
              {COMMON_ACCENT_SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  onClick={() => setForm((prev) => ({ ...prev, accentColor: hex }))}
                  title={hex}
                  className={`h-4 w-4 rounded-full border transition ${
                    form.accentColor.toLowerCase() === hex
                      ? 'scale-110 border-[#181715] ring-2 ring-black/15'
                      : 'border-black/15 hover:scale-105'
                  }`}
                  style={{ background: hex }}
                />
              ))}
            </div>
            {previewContrast !== null && previewContrast < 4.5 && (
              <span className="inline-flex items-center gap-1 text-[10.5px] text-amber-700">
                <AlertTriangle className="h-3 w-3" /> 对比度偏低 ({previewContrast.toFixed(1)}:1)
              </span>
            )}
          </div>

          {(createModalFonts.length > 0 || createModalLogos.length > 0) && (
            <div className="grid grid-cols-1 gap-2.5 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-3 sm:grid-cols-3">
              {createModalFontFaceCss && (
                <style dangerouslySetInnerHTML={{ __html: createModalFontFaceCss }} />
              )}
              {createModalFonts.length > 0 && (
                <>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-[#57554e]">标题自定义字体</span>
                    <StudioSelect
                      size="sm"
                      value={linkedResources.fontDisplayUri || ''}
                      onChange={(e) => {
                        const uri = e.target.value;
                        const hit = createModalFonts.find((f) => f.uri === uri);
                        const fam =
                          hit?.metaJson.kind === 'font' ? hit.metaJson.fontFamily : hit?.name;
                        setLinkedResources((prev) => ({
                          ...prev,
                          fontDisplayUri: uri || undefined,
                        }));
                        if (fam) {
                          setForm((prev) => ({
                            ...prev,
                            fontDisplay: `"${fam}", "PingFang SC", sans-serif`,
                          }));
                        }
                      }}
                      className="h-7 rounded-[6px] border border-black/[0.1] bg-white px-2 text-[11px]"
                    >
                      <option value="">跟随气质预设</option>
                      {createModalFonts.map((f) => (
                        <option key={f.id} value={f.uri}>
                          {f.name}
                        </option>
                      ))}
                    </StudioSelect>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-[#57554e]">正文自定义字体</span>
                    <StudioSelect
                      size="sm"
                      value={linkedResources.fontBodyUri || ''}
                      onChange={(e) => {
                        const uri = e.target.value;
                        const hit = createModalFonts.find((f) => f.uri === uri);
                        const fam =
                          hit?.metaJson.kind === 'font' ? hit.metaJson.fontFamily : hit?.name;
                        setLinkedResources((prev) => ({
                          ...prev,
                          fontBodyUri: uri || undefined,
                        }));
                        if (fam) {
                          setForm((prev) => ({
                            ...prev,
                            fontBody: `"${fam}", "PingFang SC", -apple-system, sans-serif`,
                          }));
                        }
                      }}
                      className="h-7 rounded-[6px] border border-black/[0.1] bg-white px-2 text-[11px]"
                    >
                      <option value="">跟随气质预设</option>
                      {createModalFonts.map((f) => (
                        <option key={f.id} value={f.uri}>
                          {f.name}
                        </option>
                      ))}
                    </StudioSelect>
                  </label>
                </>
              )}
              {createModalLogos.length > 0 && (
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-[#57554e]">品牌 Logo</span>
                  <StudioSelect
                    size="sm"
                    value={linkedResources.logoUri || ''}
                    onChange={(e) =>
                      setLinkedResources((prev) => ({
                        ...prev,
                        logoUri: e.target.value || undefined,
                      }))
                    }
                    className="h-7 rounded-[6px] border border-black/[0.1] bg-white px-2 text-[11px]"
                  >
                    <option value="">暂不绑定</option>
                    {createModalLogos.map((lg) => (
                      <option key={lg.id} value={lg.uri}>
                        {lg.name}
                      </option>
                    ))}
                  </StudioSelect>
                </label>
              )}
            </div>
          )}

          {/* Live Compact Preview Strip */}
          <div
            className="flex flex-wrap items-center justify-between gap-3 border p-3 transition-colors"
            style={{
              background: previewBg,
              color: previewInk,
              borderColor: isDarkHexColor(previewBg)
                ? 'rgba(255,255,255,0.14)'
                : 'rgba(24,23,21,0.1)',
              borderRadius: `${Math.min(16, form.radiusPx + 2)}px`,
            }}
          >
            <div className="min-w-0">
              <div
                className="truncate text-[13px] font-semibold"
                style={{ fontFamily: form.fontDisplay }}
              >
                {form.name.trim() ? <RawText>{form.name.trim()}</RawText> : '规范实时效果预览'}
              </div>
              <div className="truncate text-[11px] opacity-70" style={{ fontFamily: form.fontBody }}>
                {form.description.trim() ? (
                  <RawText>{form.description.trim()}</RawText>
                ) : (
                  '确认底色、文字对比度与圆角节奏，创建后仍可细调'
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <span
                className="px-2.5 py-1 text-[11px] font-medium"
                style={{
                  background: previewAccent,
                  color: previewAccentOn,
                  borderRadius: `${Math.max(2, form.radiusPx - 2)}px`,
                }}
              >
                主操作
              </span>
              <span
                className="border px-2.5 py-1 text-[11px]"
                style={{
                  background: previewSurface,
                  color: previewInk,
                  borderColor: isDarkHexColor(previewBg)
                    ? 'rgba(255,255,255,0.16)'
                    : 'rgba(24,23,21,0.14)',
                  borderRadius: `${Math.max(2, form.radiusPx - 2)}px`,
                }}
              >
                次级按钮
              </span>
            </div>
          </div>

          <div className="rounded-[9px] border border-dashed border-black/[0.14] bg-[#faf9f6] p-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] font-medium text-[#181715] hover:underline">
                  <ImagePlus className="h-4 w-4 text-[#57554e]" />
                  <span>上传参考图（可选）</span>
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => handleImageFile(e.target.files?.[0] || null)}
                  />
                </label>
                <InfoTip
                  size="xs"
                  label="参考图说明"
                  content="附带品牌或界面截图，生成时将自动提取配色与排版节奏。"
                />
              </div>
              {refImage && (
                <button
                  type="button"
                  onClick={() => setRefImage(null)}
                  className="text-[11px] text-[#8a8880] hover:text-[#181715]"
                >
                  移除参考图
                </button>
              )}
            </div>
            {refImage && (
              <img
                src={refImage}
                alt="Brand reference"
                className="mt-2 max-h-36 max-w-full w-auto rounded-[7px] border border-black/[0.08] bg-white object-contain"
              />
            )}
          </div>

          {(err || colorValidationError) && (
            <div className="text-[11.5px] text-red-600">{t(err || colorValidationError || '')}</div>
          )}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="rounded-[7px] border border-black/[0.1] px-4 py-1.5 text-[12px] text-[#57554e] hover:bg-[#f4f3ef]"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!form.name.trim() || submitting || Boolean(colorValidationError)}
            className="inline-flex items-center gap-1.5 rounded-[7px] border border-transparent bg-[#181715] px-4 py-1.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-40"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>
              {submitting
                ? refImage
                  ? '提取配色并生成规范...'
                  : '正在生成规范...'
                : '创建并保存规范'}
            </span>
          </button>
        </div>
      </form>
    </div>
  );
};
