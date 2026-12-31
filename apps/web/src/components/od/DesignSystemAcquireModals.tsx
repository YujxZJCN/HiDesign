'use client';

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  hydrateMemoryFontCacheFromStorage,
  prewarmWebFontsForHtml,
} from '../../lib/parentFontCache';
import { wrapDesignSystemSpecimenSrcDoc } from '../../lib/versionPreviewDoc';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  Globe,
  Link2,
  Loader2,
  Pencil,
  RefreshCw,
  Rss,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import {
  buildCustomDesignTokensCss,
  buildCustomSpecimenHtml,
  computeContrastOnColor,
  computeContrastRatio,
  DESIGN_SYSTEM_CATEGORIES,
  isDarkHexColor,
  isLocalCliProvider,
  isValidCssColorInput,
  localizeDesignSystemDescription,
  normalizeToHex6,
  parseTokensCssVars,
  syncDesignMdAfterTokenPatch,
  type AssetCatalog,
  type ByokProviderConfig,
  type DesignSystemCatalogItem,
  type DesignSystemSubscriptionRecord,
  type ExtractWebsiteDesignSystemResponse,
  type ImportDesignSystemFileInput,
  type ImportDesignSystemResponse,
  type ParsedImportDesignSystemDraft,
  type WebsiteDesignExtractionDraft,
  type WebsiteDesignExtractionEvidence,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
  type UiLocale,
} from '@hidesign/shared';
import { DesignSystemCategoryField } from './DesignSystemModals';
import { InfoTip } from './InfoTip';
import { StudioSelect } from './StudioSelect';
import { extractSourceDisplayHost } from '../../lib/designSystemDisplay';
import { copyTextToClipboard } from '../../lib/clipboard';
import { RawText, useI18n } from '../../lib/i18n';

const EXAMPLE_EXTRACT_URLS = [
  { label: 'linear.app', url: 'https://linear.app' },
  { label: 'stripe.com', url: 'https://stripe.com' },
  { label: 'vercel.com', url: 'https://vercel.com' },
  { label: 'notion.so', url: 'https://www.notion.so' },
];

export const EXAMPLE_SUBSCRIPTION_SOURCES = [
  {
    label: 'VoltAgent/awesome-design-md',
    url: 'github:VoltAgent/awesome-design-md/design-md',
    matchUrls: [
      'https://github.com/voltagent/awesome-design-md/tree/main/design-md',
      'https://github.com/voltagent/awesome-design-md',
      'https://github.com/voltagent/awesome-design-md/tree/main',
    ],
    hint: '社区知名品牌 DESIGN.md 合集（134 套规范）',
  },
  {
    label: 'google-labs-code/design.md',
    url: 'github:google-labs-code/design.md/examples',
    matchUrls: [
      'https://github.com/google-labs-code/design.md/tree/main/examples',
      'https://github.com/google-labs-code/design.md',
      'https://github.com/google-labs-code/design.md/tree/main',
    ],
    hint: 'Google Labs 官方 DESIGN.md 示例规范（3 套精选）',
  },
  {
    label: 'catppuccin/shadcn-ui',
    url: 'github:catppuccin/shadcn-ui/themes',
    matchUrls: [
      'https://github.com/catppuccin/shadcn-ui/tree/main/themes',
      'https://github.com/catppuccin/shadcn-ui',
      'https://github.com/catppuccin/shadcn-ui/tree/main',
    ],
    hint: 'Catppuccin Shadcn CSS 主题库（56 套浅色与深色主题）',
  },
  {
    label: 'terrazzoapp/dtcg-examples',
    url: 'github:terrazzoapp/dtcg-examples',
    matchUrls: [
      'https://github.com/terrazzoapp/dtcg-examples',
      'https://github.com/terrazzoapp/dtcg-examples/tree/main',
    ],
    hint: 'W3C Design Tokens 企业令牌示例（Apple HIG、Primer、Carbon 等 16 套）',
  },
] as const;

const SUBSCRIPTION_FILE_EXT_RE =
  /\.(?:tokens\.json|resolver\.json|hidesign-ds\.json|json|css|md|markdown|txt)$/i;

interface ComparableGithubTarget {
  owner: string;
  repo: string;
  ref?: string;
  subPath: string;
  kind: 'file' | 'dir';
}

function decodeUrlPathSegments(rawPath: string): string[] {
  return rawPath
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
}

function parseComparableGithubTarget(rawInput: string): ComparableGithubTarget | null {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return null;

  const ghShort = trimmed.match(
    /^(?:github|gh):([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:@([^/\s?#]+))?(?:\/([^?#]*))?(?:[?#].*)?$/i
  );
  if (ghShort) {
    const owner = ghShort[1].toLowerCase();
    const repo = ghShort[2].replace(/\.git$/i, '').toLowerCase();
    let ref = ghShort[3]?.trim()
      ? decodeUrlPathSegments(ghShort[3].trim()).join('/').toLowerCase()
      : undefined;
    let subPath = decodeUrlPathSegments((ghShort[4] || '').replace(/^\/+|\/+$/g, ''))
      .join('/')
      .toLowerCase();
    let kind: 'file' | 'dir' = SUBSCRIPTION_FILE_EXT_RE.test(subPath) ? 'file' : 'dir';

    if (!ref && subPath) {
      const hybrid = subPath.match(/^(tree|blob|raw)\/(.+)$/i);
      if (hybrid) {
        const mode = hybrid[1].toLowerCase();
        const segs = hybrid[2].split('/').filter(Boolean);
        if (segs.length >= 1) {
          if (
            segs[0] === 'refs' &&
            (segs[1] === 'heads' || segs[1] === 'tags') &&
            segs.length >= 3
          ) {
            ref = segs[2];
            subPath = segs.slice(3).join('/');
          } else {
            ref = segs[0];
            subPath = segs.slice(1).join('/');
          }
          kind = mode === 'tree' ? 'dir' : 'file';
        }
      }
    }
    return { owner, repo, ref, subPath, kind };
  }

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ? trimmed
    : `https://${trimmed.replace(/^\/+/, '')}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'github.com') {
    const segs = decodeUrlPathSegments(parsed.pathname);
    if (segs.length < 2) return null;
    const owner = segs[0].toLowerCase();
    const repo = segs[1].replace(/\.git$/i, '').toLowerCase();
    if (segs.length === 2) {
      return { owner, repo, ref: undefined, subPath: '', kind: 'dir' };
    }
    const mode = segs[2].toLowerCase();
    if (mode === 'tree' && segs.length >= 4) {
      const low3 = segs[3].toLowerCase();
      const low4 = segs[4]?.toLowerCase();
      if (low3 === 'refs' && (low4 === 'heads' || low4 === 'tags') && segs.length >= 6) {
        return {
          owner,
          repo,
          ref: segs[5].toLowerCase(),
          subPath: segs.slice(6).join('/').toLowerCase(),
          kind: 'dir',
        };
      }
      return {
        owner,
        repo,
        ref: low3,
        subPath: segs.slice(4).join('/').toLowerCase(),
        kind: 'dir',
      };
    }
    if ((mode === 'blob' || mode === 'raw') && segs.length >= 5) {
      const low3 = segs[3].toLowerCase();
      const low4 = segs[4]?.toLowerCase();
      if (low3 === 'refs' && (low4 === 'heads' || low4 === 'tags') && segs.length >= 7) {
        return {
          owner,
          repo,
          ref: segs[5].toLowerCase(),
          subPath: segs.slice(6).join('/').toLowerCase(),
          kind: 'file',
        };
      }
      return {
        owner,
        repo,
        ref: low3,
        subPath: segs.slice(4).join('/').toLowerCase(),
        kind: 'file',
      };
    }
    return null;
  }

  if (host === 'raw.githubusercontent.com') {
    const segs = decodeUrlPathSegments(parsed.pathname);
    if (segs.length >= 4) {
      const owner = segs[0].toLowerCase();
      const repo = segs[1].replace(/\.git$/i, '').toLowerCase();
      const low2 = segs[2].toLowerCase();
      const low3 = segs[3].toLowerCase();
      if (low2 === 'refs' && (low3 === 'heads' || low3 === 'tags') && segs.length >= 6) {
        return {
          owner,
          repo,
          ref: segs[4].toLowerCase(),
          subPath: segs.slice(5).join('/').toLowerCase(),
          kind: 'file',
        };
      }
      return {
        owner,
        repo,
        ref: low2,
        subPath: segs.slice(3).join('/').toLowerCase(),
        kind: 'file',
      };
    }
  }

  return null;
}

function normalizeComparableSubscriptionUrl(rawUrl: string): string {
  return String(rawUrl || '')
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/^gh:/i, 'github:')
    .replace(/^http:\/\//i, 'https://')
    .replace(/^https:\/\/www\./i, 'https://')
    .replace(/\/tree\/head(?=\/|$)/i, '/tree/main')
    .replace(/\.git(?=\/|$)/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function doesSubscriptionUrlMatchExample(
  rawUrl: string,
  example: (typeof EXAMPLE_SUBSCRIPTION_SOURCES)[number],
  mode: 'subscribed' | 'selected' = 'subscribed'
): boolean {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;

  const exTarget = parseComparableGithubTarget(example.url);
  const candidate = parseComparableGithubTarget(trimmed);
  if (exTarget && candidate) {
    if (
      candidate.kind !== exTarget.kind ||
      candidate.owner !== exTarget.owner ||
      candidate.repo !== exTarget.repo
    ) {
      return false;
    }
    if (candidate.subPath !== exTarget.subPath && candidate.subPath !== '') {
      return false;
    }
    if (mode === 'selected' && candidate.ref) {
      return (
        candidate.ref === 'main' ||
        candidate.ref === 'master' ||
        candidate.ref === 'head'
      );
    }
    return true;
  }

  const norm = normalizeComparableSubscriptionUrl(trimmed);
  if (!norm) return false;
  return (
    norm === normalizeComparableSubscriptionUrl(example.url) ||
    example.matchUrls.some((u) => normalizeComparableSubscriptionUrl(u) === norm)
  );
}

const FORMAT_LABELS: Record<string, string> = {
  'hidesign-json': 'HiDesign 规范包 (JSON)',
  'w3c-dtcg': 'W3C Design Tokens / Figma Tokens',
  'css-tokens': 'CSS 变量 (tokens.css)',
  'tailwind-config': 'Tailwind 主题配置',
  'design-md': 'DESIGN.md 规范文档',
  'bundle-files': '多文件组合规范包',
};

const SAMPLE_SUBSCRIPTION_FEED_JSON = JSON.stringify(
  {
    name: '团队设计规范订阅源',
    description: '适用于 HiDesign 的标准 JSON 订阅源示例，可直接托管在 GitHub Raw、静态站点或内网对象存储',
    designSystems: [
      {
        slug: 'ocean-console',
        name: '深海控制台',
        category: 'AI 与开发',
        description: '深色高对比工程控制台规范，适合监控面板与开发者平台。',
        tags: ['深色界面', '开发平台', '天青强调'],
        swatch: { accent: '#38bdf8', bg: '#0c1118', ink: '#f1f5f9' },
        tokensCss: `:root {
  --bg: #0c1118;
  --surface: #151d28;
  --fg: #f1f5f9;
  --muted: #94a3b8;
  --border: rgba(255, 255, 255, 0.12);
  --accent: #38bdf8;
  --accent-on: #0c1118;
  --radius-md: 8px;
}`,
        designMd: `# 深海控制台\n\n## 色彩系统\n- 画布 \`--bg\`: \`#0c1118\`\n- 卡片 \`--surface\`: \`#151d28\`\n- 主文字 \`--fg\`: \`#f1f5f9\`\n- 强调色 \`--accent\`: \`#38bdf8\``,
      },
    ],
  },
  null,
  2
);

const SAMPLE_SUBSCRIPTION_FEED_JSON_EN = JSON.stringify(
  {
    name: 'Team Design System Feed',
    description:
      'Sample JSON subscription feed for HiDesign — host on GitHub Raw, static CDN, or internal storage',
    designSystems: [
      {
        slug: 'ocean-console',
        name: 'Ocean Console',
        category: 'AI & Dev',
        description:
          'High-contrast dark engineering console system built for observability dashboards and developer platforms.',
        tags: ['Dark UI', 'Dev Platform', 'Cyan Accent'],
        swatch: { accent: '#38bdf8', bg: '#0c1118', ink: '#f1f5f9' },
        tokensCss: `:root {
  --bg: #0c1118;
  --surface: #151d28;
  --fg: #f1f5f9;
  --muted: #94a3b8;
  --border: rgba(255, 255, 255, 0.12);
  --accent: #38bdf8;
  --accent-on: #0c1118;
  --radius-md: 8px;
}`,
        designMd: `# Ocean Console\n\n## Color System\n- Canvas \`--bg\`: \`#0c1118\`\n- Surface \`--surface\`: \`#151d28\`\n- Foreground \`--fg\`: \`#f1f5f9\`\n- Accent \`--accent\`: \`#38bdf8\``,
      },
    ],
  },
  null,
  2
);

function formatRelativeSyncTime(iso?: string, locale: UiLocale = 'zh'): string {
  if (!iso) return locale === 'en' ? 'Not synced yet' : '尚未同步';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return locale === 'en' ? 'Synced' : '已同步';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (locale === 'en') {
    if (diffSec < 60) return 'Just synced';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return new Date(ts).toLocaleDateString('en-US');
  }
  if (diffSec < 60) return '刚刚同步';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return new Date(ts).toLocaleDateString('zh-CN');
}

// ============================================================================
// 1. Extract Design System From Website URL Modal
// ============================================================================

export const ExtractUrlDesignSystemModal: React.FC<{
  open: boolean;
  byok?: ByokProviderConfig;
  isLiveModel?: boolean;
  applyActionLabel?: string;
  onCreated: (
    item: DesignSystemCatalogItem,
    catalog?: AssetCatalog,
    extra?: {
      createdBrandKit?: WorkspaceBrandKitRecord;
      createdResources?: WorkspaceResourceRecord[];
    }
  ) => void;
  onRequireAuth?: () => void;
  onClose: () => void;
}> = ({
  open,
  byok,
  isLiveModel = false,
  applyActionLabel = '保存到规范库',
  onCreated,
  onRequireAuth,
  onClose,
}) => {
  const { locale, isEn, t, localizeNode } = useI18n();
  const [urlInput, setUrlInput] = useState('');
  const [useAi, setUseAi] = useState(isLiveModel);
  const [saveAsBrandKitDraft, setSaveAsBrandKitDraft] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [initialDraft, setInitialDraft] = useState<WebsiteDesignExtractionDraft | null>(null);
  const [draft, setDraft] = useState<WebsiteDesignExtractionDraft | null>(null);
  const [evidence, setEvidence] = useState<WebsiteDesignExtractionEvidence | null>(null);

  useEffect(() => {
    setUseAi(isLiveModel);
  }, [isLiveModel]);

  useEffect(() => {
    if (!open) {
      setError(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !extracting && !saving) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, extracting, saving, onClose]);

  const liveTokensCss = useMemo(() => {
    if (!draft) return '';
    const bg = isValidCssColorInput(draft.bgColor) ? draft.bgColor : '#ffffff';
    const isDark = isDarkHexColor(bg);
    const surface = isValidCssColorInput(draft.surfaceColor)
      ? draft.surfaceColor
      : isDark
        ? '#1c1c20'
        : '#fafafa';
    const fg = isValidCssColorInput(draft.inkColor)
      ? draft.inkColor
      : isDark
        ? '#f4f4f5'
        : '#171717';
    const muted = isValidCssColorInput(draft.mutedColor)
      ? draft.mutedColor
      : isDark
        ? '#a1a1aa'
        : '#5c5c5c';
    const border = isValidCssColorInput(draft.borderColor)
      ? draft.borderColor
      : isDark
        ? 'rgba(255, 255, 255, 0.12)'
        : 'rgba(0, 0, 0, 0.09)';
    const accent = isValidCssColorInput(draft.accentColor) ? draft.accentColor : '#181715';
    const accentOn = computeContrastOnColor(accent);
    return buildCustomDesignTokensCss({
      name: draft.name.trim() || '网址提炼规范',
      slug: `custom-${draft.slugHint || 'web'}`,
      bg,
      surface,
      fg,
      muted,
      border,
      accent,
      accentOn,
      fontDisplay: draft.fontDisplay,
      fontBody: draft.fontBody,
      radius: draft.radiusPx,
      isDark,
    });
  }, [draft]);

  const extractIframeRef = useRef<HTMLIFrameElement | null>(null);
  const seededExtractPreviewRef = useRef<{
    seed: WebsiteDesignExtractionDraft;
    srcDoc: string;
  } | null>(null);

  const previewHtml = useMemo(() => {
    if (!draft) {
      seededExtractPreviewRef.current = null;
      return '';
    }
    const seedKey = initialDraft || draft;
    if (seededExtractPreviewRef.current && seededExtractPreviewRef.current.seed === seedKey) {
      return seededExtractPreviewRef.current.srcDoc;
    }
    const built = wrapDesignSystemSpecimenSrcDoc(
      buildCustomSpecimenHtml({
        name: draft.name.trim() || (isEn ? 'Extracted Design System' : '网址提炼规范'),
        category: draft.category.trim() || '品牌定制',
        description: draft.description,
        tokensCss: liveTokensCss || draft.tokensCss,
        locale,
      })
    );
    seededExtractPreviewRef.current = { seed: seedKey, srcDoc: built };
    return built;
  }, [draft, initialDraft, liveTokensCss, locale, isEn]);

  const postExtractedSpecimenLiveUpdate = useCallback(() => {
    const win = extractIframeRef.current?.contentWindow;
    if (!draft || !win) return;
    const activeCss = liveTokensCss || draft.tokensCss;
    const vars = parseTokensCssVars(activeCss);
    const rawCat = draft.category.trim() || '品牌定制';
    try {
      win.postMessage(
        {
          type: 'HIDESIGN_SPECIMEN_LIVE_UPDATE',
          locale,
          name: draft.name.trim() || (isEn ? 'Extracted Design System' : '网址提炼规范'),
          category: isEn ? t(rawCat) : rawCat,
          description: draft.description.trim(),
          tokensCss: activeCss,
          labels: {
            bg: vars['--bg'] || draft.bgColor,
            surface: vars['--surface'] || draft.surfaceColor,
            fg: vars['--fg'] || vars['--ink'] || draft.inkColor,
            accent: vars['--accent'] || draft.accentColor,
            radius: vars['--radius-md'] || vars['--radius'] || `${draft.radiusPx}px`,
          },
        },
        '*'
      );
    } catch {
      // ignore detached frame
    }
  }, [draft, liveTokensCss, locale, isEn, t]);

  useEffect(() => {
    if (!open || !draft) return;
    postExtractedSpecimenLiveUpdate();
  }, [open, draft, postExtractedSpecimenLiveUpdate]);

  if (!open) return null;

  const handleExtract = async (targetUrl?: string) => {
    const raw = (targetUrl ?? urlInput).trim();
    if (!raw || extracting || saving) return;
    setExtracting(true);
    setError(null);
    try {
      const [res] = await Promise.all([
        fetch('/api/assets/extract-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: raw,
            previewOnly: true,
            useAiEnhancement: useAi,
            byok:
              useAi && byok && (byok.apiKey.trim() || isLocalCliProvider(byok.provider))
                ? byok
                : undefined,
          }),
        }),
        hydrateMemoryFontCacheFromStorage(),
      ]);
      const json = (await res.json().catch(() => null)) as
        | (ExtractWebsiteDesignSystemResponse & { error?: string })
        | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setError('请先登录工作空间后再提炼设计规范');
        return;
      }
      if (!res.ok || !json?.draft || !json?.evidence) {
        setError(json?.error || `网址解析失败 (HTTP ${res.status})`);
        return;
      }
      const extractedDraft = json.draft;
      const specimenRawHtml = buildCustomSpecimenHtml({
        name: extractedDraft.name.trim() || (isEn ? 'Extracted Design System' : '网址提炼规范'),
        category: extractedDraft.category.trim() || '品牌定制',
        description: extractedDraft.description,
        tokensCss: extractedDraft.tokensCss,
        locale,
      });
      await prewarmWebFontsForHtml([
        { html: specimenRawHtml, extraCssList: [extractedDraft.tokensCss] },
      ]).catch(() => undefined);
      setInitialDraft(extractedDraft);
      setDraft(extractedDraft);
      setEvidence(json.evidence);
      const det = json.evidence.detectedAssets;
      setSaveAsBrandKitDraft(
        Boolean(det?.logoSvg || (det?.icons && det.icons.length > 0) || (det?.webFonts && det.webFonts.length > 0))
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常，网址解析失败');
    } finally {
      setExtracting(false);
    }
  };

  const handleDraftColorChange = (
    key: 'accentColor' | 'bgColor' | 'surfaceColor' | 'inkColor',
    nextVal: string
  ) => {
    setDraft((prev) => {
      if (!prev) return prev;
      if (key !== 'bgColor' || !isValidCssColorInput(nextVal)) {
        return { ...prev, [key]: nextVal };
      }
      const wasDark = isDarkHexColor(prev.bgColor);
      const nextDark = isDarkHexColor(nextVal);
      if (wasDark === nextDark) {
        return { ...prev, bgColor: nextVal };
      }
      const nextSurface = nextDark
        ? '#1c1c20'
        : nextVal.toLowerCase() === '#ffffff' || nextVal.toLowerCase() === '#fff'
          ? '#fafafa'
          : '#ffffff';
      const nextInk = nextDark ? '#f4f4f5' : '#171717';
      const nextMuted = nextDark ? '#a1a1aa' : '#5c5c5c';
      const nextBorder = nextDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)';
      return {
        ...prev,
        bgColor: nextVal,
        surfaceColor: nextSurface,
        inkColor: nextInk,
        mutedColor: nextMuted,
        borderColor: nextBorder,
        styleMood: nextDark ? 'dark' : prev.styleMood === 'dark' ? 'minimal' : prev.styleMood,
      };
    });
  };

  const buildSyncedDesignMd = (
    base: WebsiteDesignExtractionDraft,
    current: WebsiteDesignExtractionDraft,
    resolvedCategory: string,
    resolvedDesc: string
  ): string => {
    const bg = isValidCssColorInput(current.bgColor) ? current.bgColor : base.bgColor;
    const isDark = isDarkHexColor(bg);
    const surface = isValidCssColorInput(current.surfaceColor)
      ? current.surfaceColor
      : isDark
        ? '#1c1c20'
        : '#fafafa';
    const fg = isValidCssColorInput(current.inkColor)
      ? current.inkColor
      : isDark
        ? '#f4f4f5'
        : '#171717';
    const muted = isValidCssColorInput(current.mutedColor)
      ? current.mutedColor
      : isDark
        ? '#a1a1aa'
        : '#5c5c5c';
    const border = isValidCssColorInput(current.borderColor)
      ? current.borderColor
      : isDark
        ? 'rgba(255, 255, 255, 0.12)'
        : 'rgba(0, 0, 0, 0.09)';
    const accent = isValidCssColorInput(current.accentColor) ? current.accentColor : base.accentColor;
    const accentOn = computeContrastOnColor(accent);
    const nextName = current.name.trim() || base.name;
    const nextMood = isDark ? 'dark' : current.styleMood === 'dark' ? 'minimal' : current.styleMood;

    let synced = syncDesignMdAfterTokenPatch(
      current.designMd,
      {
        bg: base.bgColor,
        surface: base.surfaceColor,
        fg: base.inkColor,
        muted: base.mutedColor,
        accent: base.accentColor,
        border: base.borderColor,
        radius: base.radiusPx,
      },
      {
        name: nextName,
        category: resolvedCategory,
        mood: nextMood,
        description: resolvedDesc,
        bg,
        surface,
        fg,
        muted,
        accent,
        accentOn,
        border,
        radius: current.radiusPx,
        fontDisplay: current.fontDisplay,
        fontBody: current.fontBody,
      }
    );

    if (nextName !== base.name) {
      synced = synced.replace(
        /^#\s+[^\r\n]+?(?=\s+—\s+网址提炼视觉设计规范|$)/m,
        `# ${nextName}`
      );
    }
    if (resolvedCategory !== base.category) {
      synced = synced.replace(/(-\s*\*\*分类\*\*[：:]\s*)[^\r\n]+/, `$1${resolvedCategory}`);
    }
    if (resolvedDesc !== base.description) {
      synced = synced.replace(/(-\s*\*\*说明\*\*[：:]\s*)[^\r\n]+/, `$1${resolvedDesc}`);
    }
    return synced;
  };

  const handleSaveExtracted = async () => {
    if (!draft || !evidence || saving) return;
    if (!draft.name.trim()) {
      setError('请填写规范名称');
      return;
    }
    setSaving(true);
    setError(null);
    const resolvedCategory = draft.category.trim() || '品牌定制';
    const resolvedDesc =
      draft.description.trim() ||
      (isEn
        ? `Visual design system extracted from ${evidence.hostname}`
        : `提炼自 ${evidence.hostname} 的视觉规范`);
    const syncedDesignMd = buildSyncedDesignMd(
      initialDraft || draft,
      draft,
      resolvedCategory,
      resolvedDesc
    );
    try {
      const res = saveAsBrandKitDraft
        ? await fetch('/api/assets/extract-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: evidence.finalUrl,
              name: draft.name.trim(),
              category: resolvedCategory,
              previewOnly: false,
              saveAsBrandKit: true,
              useAiEnhancement: false,
              draftOverrides: {
                name: draft.name.trim(),
                category: resolvedCategory,
                description: resolvedDesc,
                accentColor: draft.accentColor,
                bgColor: draft.bgColor,
                surfaceColor: draft.surfaceColor,
                inkColor: draft.inkColor,
                mutedColor: draft.mutedColor,
                borderColor: draft.borderColor,
                radiusPx: draft.radiusPx,
                tokensCss: liveTokensCss || draft.tokensCss,
                designMd: syncedDesignMd,
              },
            }),
          })
        : await fetch('/api/assets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: draft.name.trim(),
              slugHint: draft.slugHint,
              category: resolvedCategory,
              description: resolvedDesc,
              tags: draft.tags,
              source: {
                type: 'url-extract',
                url: evidence.finalUrl,
                syncedAt: new Date().toISOString(),
              },
              styleMood: isDarkHexColor(draft.bgColor) ? 'dark' : draft.styleMood,
              accentColor: draft.accentColor,
              bgColor: draft.bgColor,
              surfaceColor: draft.surfaceColor,
              inkColor: draft.inkColor,
              mutedColor: draft.mutedColor,
              borderColor: draft.borderColor,
              radiusPx: draft.radiusPx,
              fontDisplay: draft.fontDisplay,
              fontBody: draft.fontBody,
              tokensCss: liveTokensCss || draft.tokensCss,
              designMd: syncedDesignMd,
              skipLlmEnrichment: true,
            }),
          });
      const json = (await res.json().catch(() => null)) as {
        designSystem?: DesignSystemCatalogItem;
        catalog?: AssetCatalog;
        createdBrandKit?: WorkspaceBrandKitRecord;
        createdResources?: WorkspaceResourceRecord[];
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setError('请先登录工作空间后再保存设计规范');
        return;
      }
      if (!res.ok || !json?.designSystem) {
        setError(json?.error || `保存失败 (HTTP ${res.status})`);
        return;
      }
      onCreated(json.designSystem, json.catalog, {
        createdBrandKit: json.createdBrandKit,
        createdResources: json.createdResources,
      });
      setUrlInput('');
      setInitialDraft(null);
      setDraft(null);
      setEvidence(null);
      setSaveAsBrandKitDraft(false);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常，保存失败');
    } finally {
      setSaving(false);
    }
  };

  return localizeNode(
    <div
      className="od-safe-modal-overlay fixed inset-0 z-50 grid place-items-center bg-black/35 p-3 sm:p-4"
      onClick={() => {
        if (!extracting && !saving) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="从网址提炼设计规范"
        onClick={(e) => e.stopPropagation()}
        className={`od-modal-max-h flex max-h-[90vh] w-full flex-col overflow-hidden rounded-[10px] border border-black/[0.12] bg-white shadow-[0_18px_48px_rgba(24,23,21,0.16)] ${
          draft ? 'max-w-5xl' : 'max-w-xl'
        }`}
      >
        <div className="flex items-center justify-between border-b border-black/[0.06] px-5 py-3.5">
          <div className="flex items-center gap-2 text-[14px] font-medium text-[#181715]">
            <Globe className="h-4 w-4 text-[#57554e]" />
            <span>从网址提炼设计规范</span>
            <InfoTip
              align="start"
              label="网址提炼说明"
              content="优先通过受保护的无头浏览器真实渲染页面，结合计算样式、首屏色彩占比与 CSS 变量精准提炼主辅色板、字体栈和圆角几何；无浏览器环境时自动降级为静态样式解析，绝不复制原站业务文案。"
            />
          </div>
          <button
            type="button"
            disabled={extracting || saving}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04] hover:text-[#181715]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* URL Input Bar */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleExtract();
          }}
          className="border-b border-black/[0.06] bg-[#faf9f6] px-5 py-3.5"
        >
          <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <div className="relative min-w-0 flex-1">
              <Link2 className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#8a8880]" />
              <input
                type="text"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="输入网站地址，例如：https://linear.app 或 stripe.com"
                disabled={extracting || saving}
                className="h-9 w-full rounded-[7px] border border-black/[0.12] bg-white pr-3 pl-8 text-[12.5px] text-[#181715] outline-none focus:border-black/[0.32]"
              />
            </div>
            <button
              type="submit"
              disabled={!urlInput.trim() || extracting || saving}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] bg-[#181715] px-4 text-[12px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-45"
            >
              {extracting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>解析样式中...</span>
                </>
              ) : (
                <>
                  <Globe className="h-3.5 w-3.5" />
                  <span>{draft ? '重新提炼' : '开始提炼'}</span>
                </>
              )}
            </button>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#68665f]">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[#8a8880]">示例：</span>
              {EXAMPLE_EXTRACT_URLS.map((ex) => (
                <button
                  key={ex.url}
                  type="button"
                  disabled={extracting || saving}
                  onClick={() => setUrlInput(ex.url)}
                  className="rounded-[5px] border border-black/[0.08] bg-white px-2 py-0.5 font-mono text-[10.5px] text-[#57554e] transition hover:border-black/[0.25] hover:text-[#181715]"
                >
                  {ex.label}
                </button>
              ))}
            </div>
            <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
              <input
                type="checkbox"
                checked={useAi}
                disabled={!isLiveModel || extracting || saving}
                onChange={(e) => setUseAi(e.target.checked)}
                className="rounded border-black/20 accent-[#181715]"
              />
              <Wand2 className="h-3 w-3 text-[#68665f]" />
              <span>{isLiveModel ? '结合模型润色规范文档' : '离线静态样式提炼（未配置模型）'}</span>
            </label>
          </div>
        </form>

        {error && (
          <div className="flex items-center justify-between border-b border-red-200 bg-red-50 px-5 py-2 text-[12px] text-red-700">
            <span className="flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{t(error)}</span>
            </span>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="关闭错误提示"
              className="text-red-500"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Body */}
        {!draft || !evidence ? (
          <div className="p-6 text-[12px] leading-relaxed text-[#68665f]">
            <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-5 text-center">
              <Globe className="mx-auto h-6 w-6 text-[#8a8880]" />
              <div className="mt-2 text-[13px] font-medium text-[#181715]">
                输入任意公开网址，自动解析其视觉设计语言
              </div>
              <p className="mx-auto mt-1 max-w-md text-[11.5px] text-[#8a8880]">
                优先在真实浏览器环境中渲染页面并读取计算样式、首屏画布色、主按钮强调色、实际加载字体与组件圆角（无浏览器时自动降级静态 CSS 解析），并实时预览组件效果。
              </p>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:grid lg:grid-cols-[minmax(340px,410px)_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)] lg:overflow-hidden">
            {/* Left editable parameters & extraction evidence */}
            <div className="thin-scroll space-y-4 border-b border-black/[0.06] bg-white p-5 lg:min-h-0 lg:overflow-y-auto lg:border-r lg:border-b-0">
              {/* Evidence Chips */}
              <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                <span className="rounded bg-[#f4f3ef] px-2 py-0.5 font-mono text-[#3d3c37]">
                  <RawText>{evidence.hostname}</RawText>
                </span>
                {evidence.captureMode === 'browser' ? (
                  <span
                    title={
                      evidence.screenshotAnalyzed
                        ? '已通过真实浏览器渲染并结合首屏像素校验'
                        : '已通过真实浏览器渲染并读取计算样式'
                    }
                    className="rounded bg-blue-50 px-2 py-0.5 font-medium text-blue-700"
                  >
                    真实渲染采集
                  </span>
                ) : (
                  <span
                    title={t(evidence.captureNote || '基于 HTML 与 CSS 样式表静态解析')}
                    className="rounded bg-[#f4f3ef] px-2 py-0.5 text-[#57554e]"
                  >
                    静态样式解析
                  </span>
                )}
                <span className="rounded bg-[#f4f3ef] px-2 py-0.5 text-[#57554e]">
                  {evidence.stylesheetsAnalyzed} 份样式表
                </span>
                <span className="rounded bg-[#f4f3ef] px-2 py-0.5 text-[#57554e]">
                  {evidence.cssVarsFound} 个 CSS 变量
                </span>
                {evidence.llmEnhanced && (
                  <span className="rounded bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700">
                    {evidence.visionEnhanced ? '视觉模型已校对' : '模型已润色'}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-[#57554e]">规范名称 *</span>
                  <input
                    value={draft.name}
                    maxLength={48}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    className="w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] text-[#181715] outline-none focus:border-black/[0.3] focus:bg-white"
                  />
                </label>
                <div className="space-y-1">
                  <span className="text-[11px] font-medium text-[#57554e]">所属分类</span>
                  <DesignSystemCategoryField
                    compact
                    value={draft.category}
                    onChange={(category) => setDraft({ ...draft, category })}
                  />
                </div>
              </div>

              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-[#57554e]">风格描述</span>
                <textarea
                  rows={2}
                  maxLength={240}
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  className="w-full resize-none rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] text-[#181715] outline-none focus:border-black/[0.3] focus:bg-white"
                />
              </label>

              {/* Extracted Colors */}
              <div className="space-y-2 border-t border-black/[0.06] pt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11.5px] font-medium text-[#181715]">提炼色板（可微调）</span>
                  {(() => {
                    const ratio =
                      isValidCssColorInput(draft.bgColor) && isValidCssColorInput(draft.inkColor)
                        ? computeContrastRatio(draft.bgColor, draft.inkColor)
                        : null;
                    if (ratio === null || ratio >= 4.5) return null;
                    return (
                      <span className="inline-flex items-center gap-1 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-800 ring-1 ring-amber-200">
                        <AlertTriangle className="h-3 w-3 shrink-0" />
                        <span>对比度偏低 ({ratio.toFixed(1)}:1)</span>
                      </span>
                    );
                  })()}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      ['强调色', 'accentColor', '#1d4ed8'],
                      ['画布底色', 'bgColor', '#ffffff'],
                      ['表面层', 'surfaceColor', '#fafafa'],
                      ['主文字', 'inkColor', '#171717'],
                    ] as const
                  ).map(([label, key, fb]) => (
                    <label key={key} className="space-y-1">
                      <span className="text-[10.5px] text-[#68665f]">{label}</span>
                      <div className="flex items-center gap-1.5 rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2 py-1">
                        <input
                          type="color"
                          value={normalizeToHex6(draft[key], fb)}
                          onChange={(e) => handleDraftColorChange(key, e.target.value)}
                          className="h-4 w-4 shrink-0 cursor-pointer rounded-[4px]"
                        />
                        <input
                          type="text"
                          value={draft[key]}
                          onChange={(e) => handleDraftColorChange(key, e.target.value)}
                          className="w-full min-w-0 bg-transparent font-mono text-[10.5px] text-[#181715] outline-none"
                        />
                      </div>
                    </label>
                  ))}
                </div>

                {evidence.detectedColors.length > 0 && (
                  <div className="space-y-1 pt-1">
                    <span className="text-[10.5px] text-[#8a8880]">
                      网页检测到的其他高频色（点击设为主强调色）：
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {evidence.detectedColors.slice(0, 10).map((hex) => (
                        <button
                          key={hex}
                          type="button"
                          title={`将 ${hex} 设为主强调色`}
                          onClick={() => setDraft({ ...draft, accentColor: hex })}
                          className={`h-4 w-4 rounded-full border transition ${
                            draft.accentColor.toLowerCase() === hex.toLowerCase()
                              ? 'scale-110 border-[#181715] ring-2 ring-black/15'
                              : 'border-black/15 hover:scale-105'
                          }`}
                          style={{ background: hex }}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-2 border-t border-black/[0.06] pt-3">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-medium text-[#57554e]">提炼圆角</span>
                  <span className="font-mono text-[#68665f]">{draft.radiusPx}px</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={24}
                  value={draft.radiusPx}
                  onChange={(e) => setDraft({ ...draft, radiusPx: Number(e.target.value) })}
                  className="w-full accent-[#181715]"
                />
                {evidence.detectedFonts.length > 0 && (
                  <div className="text-[10.5px] text-[#8a8880]">
                    检测字体：{evidence.detectedFonts.slice(0, 4).join(' · ')}
                  </div>
                )}
              </div>

              {/* 1-Click Draft Brand Kit Bundle Option */}
              <div className="space-y-1.5 border-t border-black/[0.06] pt-3">
                <label className="flex cursor-pointer items-start gap-2 rounded-[7px] border border-black/[0.08] bg-[#faf9f6] px-2.5 py-2">
                  <input
                    type="checkbox"
                    data-save-extracted-brand-kit="true"
                    checked={saveAsBrandKitDraft}
                    onChange={(e) => setSaveAsBrandKitDraft(e.target.checked)}
                    className="mt-0.5 rounded border-black/20 accent-[#181715]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-[11.5px] font-medium text-[#181715]">
                      同时整理为参考品牌套装草稿
                    </div>
                    <div className="mt-0.5 text-[10.5px] leading-snug text-[#68665f]">
                      {(() => {
                        const det = evidence.detectedAssets;
                        const hasLogo = Boolean(det?.logoSvg);
                        const iconCount = det?.icons?.length || 0;
                        const fontCount = det?.webFonts?.length || 0;
                        if (!hasLogo && iconCount === 0 && fontCount === 0) {
                          return isEn
                            ? 'Bundles this extracted visual spec into a Workspace Brand Kit tagged "Internal Demo Only".'
                            : '将该提炼规范打包为空间品牌套装草稿（默认标记「仅限内部演示」）。';
                        }
                        return isEn
                          ? `Detected ${hasLogo ? 'SVG Logo' : ''}${hasLogo && iconCount > 0 ? ' · ' : ''}${iconCount > 0 ? `${iconCount} SVG icons` : ''}${(hasLogo || iconCount > 0) && fontCount > 0 ? ' · ' : ''}${fontCount > 0 ? `${fontCount} WebFont(s)` : ''} — auto-saved to Resource Library as "Internal Demo Only".`
                          : `已识别${hasLogo ? ' SVG 标识' : ''}${hasLogo && iconCount > 0 ? ' ·' : ''}${iconCount > 0 ? ` ${iconCount} 枚 SVG 图标` : ''}${(hasLogo || iconCount > 0) && fontCount > 0 ? ' ·' : ''}${fontCount > 0 ? ` ${fontCount} 款 WebFont` : ''}，一并存入资源库并标记「仅限内部演示」。`;
                      })()}
                    </div>
                  </div>
                </label>
              </div>
            </div>

            {/* Right Live Specimen Preview */}
            <div className="flex h-[380px] flex-col bg-[#f4f3ef] lg:h-full lg:min-h-0">
              <div className="flex h-8 shrink-0 items-center justify-between border-b border-black/[0.06] bg-[#faf9f6] px-3.5 text-[11px] text-[#68665f]">
                <span className="font-medium text-[#181715]">组件效果实时预览</span>
                <span className="font-mono text-[10.5px] text-[#8a8880]">
                  {draft.bgColor} · {draft.accentColor}
                </span>
              </div>
              <div className="flex-1 min-h-0 p-3">
                <iframe
                  ref={extractIframeRef}
                  title="extracted-website-specimen"
                  srcDoc={previewHtml}
                  sandbox="allow-scripts"
                  onLoad={postExtractedSpecimenLiveUpdate}
                  className={`h-full w-full rounded-[8px] border border-black/[0.08] ${
                    isDarkHexColor(draft.bgColor)
                      ? 'od-proto-surface-dark'
                      : 'od-proto-surface-light'
                  }`}
                />
              </div>
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-black/[0.06] bg-[#faf9f6] px-5 py-3">
          <span className="text-[11px] text-[#8a8880]">
            {draft ? '保存后可在设计规范库或项目中随时再次编辑细调' : '支持任意公开 http(s):// 网站'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={extracting || saving}
              onClick={onClose}
              className="rounded-[7px] border border-black/[0.1] bg-white px-3.5 py-1.5 text-[12px] text-[#57554e] hover:bg-[#f4f3ef]"
            >
              取消
            </button>
            {draft && (
              <button
                type="button"
                disabled={saving || !draft.name.trim()}
                onClick={() => void handleSaveExtracted()}
                className="inline-flex items-center gap-1.5 rounded-[7px] border border-transparent bg-[#181715] px-4 py-1.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-45"
              >
                {saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
                <span>{saving ? '保存中...' : applyActionLabel}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

// ============================================================================
// 2. Import Design System Modal (File / Paste / Remote URL)
// ============================================================================

export const ImportDesignSystemModal: React.FC<{
  open: boolean;
  onImported: (items: DesignSystemCatalogItem[], catalog?: AssetCatalog) => void;
  onRequireAuth?: () => void;
  onClose: () => void;
}> = ({ open, onImported, onRequireAuth, onClose }) => {
  const { locale, isEn, t, localizeNode } = useI18n();
  const [mode, setMode] = useState<'file' | 'paste' | 'url'>('file');
  const [files, setFiles] = useState<ImportDesignSystemFileInput[]>([]);
  const [pasteText, setPasteText] = useState('');
  const [pasteName, setPasteName] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [categoryOverride, setCategoryOverride] = useState('');
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewResult, setPreviewResult] = useState<ImportDesignSystemResponse | null>(null);
  const [selectedSet, setSelectedSet] = useState<Set<number>>(new Set());
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setError(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !parsing && !importing) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, parsing, importing, onClose]);

  if (!open) return null;

  const readSelectedFiles = async (fileList: FileList | File[]) => {
    setError(null);
    const list = Array.from(fileList).slice(0, 40);
    const loaded: ImportDesignSystemFileInput[] = [];
    for (const file of list) {
      if (file.size > 1_500_000) {
        setError(`文件「${file.name}」超过 1.5MB 限制`);
        continue;
      }
      const text = await file.text();
      loaded.push({ name: file.name, content: text });
    }
    if (loaded.length > 0) {
      setFiles((prev) => [...prev, ...loaded].slice(0, 40));
      setPreviewResult(null);
    }
  };

  const buildRequestPayload = (previewOnly: boolean) => ({
    ...(mode === 'file' ? { files } : {}),
    ...(mode === 'paste' ? { content: pasteText, nameOverride: pasteName.trim() || undefined } : {}),
    ...(mode === 'url' ? { url: remoteUrl.trim() } : {}),
    categoryOverride: categoryOverride.trim() || undefined,
    previewOnly,
    ...(!previewOnly && previewResult
      ? { selectedIndices: Array.from(selectedSet).sort((a, b) => a - b) }
      : {}),
  });

  const canParse =
    (mode === 'file' && files.length > 0) ||
    (mode === 'paste' && pasteText.trim().length > 0) ||
    (mode === 'url' && remoteUrl.trim().length > 0);

  const handleParsePreview = async () => {
    if (!canParse || parsing || importing) return;
    setParsing(true);
    setError(null);
    try {
      const res = await fetch('/api/assets/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildRequestPayload(true)),
      });
      const json = (await res.json().catch(() => null)) as
        | (ImportDesignSystemResponse & { error?: string })
        | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setError('请先登录工作空间后再导入设计规范');
        return;
      }
      if (!res.ok || !json?.drafts) {
        setError(json?.error || `解析失败 (HTTP ${res.status})`);
        return;
      }
      setPreviewResult(json);
      setSelectedSet(new Set(json.drafts.map((_, i) => i)));
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常，解析失败');
    } finally {
      setParsing(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!previewResult || selectedSet.size === 0 || importing) return;
    setImporting(true);
    setError(null);
    try {
      const res = await fetch('/api/assets/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildRequestPayload(false)),
      });
      const json = (await res.json().catch(() => null)) as
        | (ImportDesignSystemResponse & { error?: string })
        | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setError('请先登录工作空间后再导入设计规范');
        return;
      }
      if (!res.ok || !json?.imported) {
        setError(json?.error || `导入失败 (HTTP ${res.status})`);
        return;
      }
      onImported(json.imported, json.catalog);
      setFiles([]);
      setPasteText('');
      setPasteName('');
      setRemoteUrl('');
      setCategoryOverride('');
      setPreviewResult(null);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常，导入失败');
    } finally {
      setImporting(false);
    }
  };

  return localizeNode(
    <div
      className="od-safe-modal-overlay fixed inset-0 z-50 grid place-items-center bg-black/35 p-3 sm:p-4"
      onClick={() => {
        if (!parsing && !importing) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="导入设计规范"
        onClick={(e) => e.stopPropagation()}
        className="od-modal-max-h flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-[10px] border border-black/[0.12] bg-white shadow-[0_18px_48px_rgba(24,23,21,0.16)]"
      >
        <div className="flex items-center justify-between border-b border-black/[0.06] px-5 py-3.5">
          <div className="flex items-center gap-2 text-[14px] font-medium text-[#181715]">
            <Upload className="h-4 w-4 text-[#57554e]" />
            <span>导入设计规范</span>
            <InfoTip
              align="start"
              label="支持格式说明"
              content="自动识别 HiDesign 规范包 (.json)、W3C Design Tokens / Figma Tokens Studio (.tokens.json)、CSS 变量 (tokens.css)、Tailwind @theme 与 DESIGN.md；支持多文件组合拖入。"
            />
          </div>
          <button
            type="button"
            disabled={parsing || importing}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04] hover:text-[#181715]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="thin-scroll flex-1 space-y-4 overflow-y-auto p-5 text-[12px]">
          {/* Source Mode Switcher */}
          <div className="grid grid-cols-3 rounded-[7px] bg-[#f4f3ef] p-[2px] gap-0.5">
            {(
              [
                {
                  id: 'file',
                  label: '上传 / 拖入文件',
                  mobileEn: 'Upload Files',
                  desktopEn: 'Upload / Drop Files',
                },
                {
                  id: 'paste',
                  label: '粘贴 JSON / CSS / MD',
                  mobileEn: 'Paste Code',
                  desktopEn: 'Paste JSON / CSS / MD',
                },
                {
                  id: 'url',
                  label: '远程文件链接',
                  mobileEn: 'Remote URL',
                  desktopEn: 'Remote URL / GitHub',
                },
              ] as const
            ).map((tItem) => (
              <button
                key={tItem.id}
                type="button"
                onClick={() => {
                  setMode(tItem.id);
                  setPreviewResult(null);
                  setError(null);
                }}
                className={`flex min-w-0 items-center justify-center whitespace-nowrap rounded-[5px] px-1.5 py-1.5 text-[11px] transition sm:px-2 sm:text-[12px] ${
                  mode === tItem.id
                    ? 'bg-white font-medium text-[#181715] shadow-xs'
                    : 'text-[#68665f] hover:text-[#181715]'
                }`}
              >
                {isEn ? (
                  <>
                    <span className="sm:hidden">{tItem.mobileEn}</span>
                    <span className="hidden sm:inline">{tItem.desktopEn}</span>
                  </>
                ) : (
                  tItem.label
                )}
              </button>
            ))}
          </div>

          {mode === 'file' && (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (e.dataTransfer.files?.length) {
                  void readSelectedFiles(e.dataTransfer.files);
                }
              }}
              className="rounded-[9px] border border-dashed border-black/[0.16] bg-[#faf9f6] p-5 text-center transition hover:border-black/[0.3]"
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".json,.css,.md,.markdown,.txt"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) {
                    void readSelectedFiles(e.target.files);
                  }
                  e.target.value = '';
                }}
              />
              <FileCode2 className="mx-auto h-6 w-6 text-[#8a8880]" />
              <div className="mt-2 text-[12.5px] font-medium text-[#181715]">
                拖入文件或点击选择（支持多文件组合）
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-[#8a8880]">
                {isEn ? (
                  <>
                    Supports{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      .hidesign-ds.json
                    </code>
                    , W3C{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      .tokens.json
                    </code>
                    ,{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      tokens.css
                    </code>
                    , and{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      DESIGN.md
                    </code>{' '}
                    (dropping{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      tokens.css
                    </code>{' '}
                    +{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      DESIGN.md
                    </code>{' '}
                    together merges them into one system)
                  </>
                ) : (
                  <>
                    支持{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      .hidesign-ds.json
                    </code>
                    、W3C{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      .tokens.json
                    </code>
                    、
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      tokens.css
                    </code>
                    、
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      DESIGN.md
                    </code>
                    （同时拖入{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      tokens.css
                    </code>{' '}
                    +{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      DESIGN.md
                    </code>{' '}
                    将自动合并为一套规范）
                  </>
                )}
              </p>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="mt-3 inline-flex items-center gap-1.5 rounded-[7px] border border-black/[0.14] bg-white px-3.5 py-1.5 text-[12px] font-medium text-[#181715] hover:border-black/[0.3]"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>选择文件</span>
              </button>

              {files.length > 0 && (
                <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                  {files.map((f, idx) => (
                    <span
                      key={`${f.name}-${idx}`}
                      className="inline-flex items-center gap-1.5 rounded-[6px] border border-black/[0.08] bg-white px-2.5 py-1 font-mono text-[11px] text-[#3d3c37]"
                    >
                      <span><RawText>{f.name}</RawText></span>
                      <button
                        type="button"
                        aria-label={`移除 ${f.name}`}
                        onClick={() => {
                          setFiles((prev) => prev.filter((_, i) => i !== idx));
                          setPreviewResult(null);
                        }}
                        className="text-[#8a8880] hover:text-red-600"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {mode === 'paste' && (
            <div className="space-y-2.5">
              <label className="block space-y-1">
                <span className="font-medium text-[#57554e]">规范名称（可选，未填时自动识别）</span>
                <input
                  value={pasteName}
                  maxLength={48}
                  onChange={(e) => {
                    setPasteName(e.target.value);
                    setPreviewResult(null);
                  }}
                  placeholder="例如：极简青瓷系统"
                  className="w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-1.5 outline-none focus:border-black/[0.3] focus:bg-white"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-[#57554e]">粘贴规范内容</span>
                <textarea
                  rows={7}
                  value={pasteText}
                  onChange={(e) => {
                    setPasteText(e.target.value);
                    setPreviewResult(null);
                  }}
                  spellCheck={false}
                  placeholder={
                    isEn
                      ? `:root {\n  --bg: #ffffff;\n  --surface: #fafafa;\n  --fg: #181715;\n  --accent: #0f766e;\n  --radius-md: 10px;\n}\n\nOr paste HiDesign JSON / W3C Design Tokens / DESIGN.md ...`
                      : `:root {\n  --bg: #ffffff;\n  --surface: #fafafa;\n  --fg: #181715;\n  --accent: #0f766e;\n  --radius-md: 10px;\n}\n\n或粘贴 HiDesign JSON / W3C Design Tokens / DESIGN.md ...`
                  }
                  className="thin-scroll w-full resize-y rounded-[7px] border border-black/[0.1] bg-[#faf9f6] p-3 font-mono text-[11.5px] leading-relaxed text-[#181715] outline-none focus:border-black/[0.3] focus:bg-white"
                />
              </label>
            </div>
          )}

          {mode === 'url' && (
            <label className="block space-y-1.5">
              <span className="font-medium text-[#57554e]">远程规范文件或 GitHub 仓库/目录链接（一次性导入）</span>
              <input
                value={remoteUrl}
                onChange={(e) => {
                  setRemoteUrl(e.target.value);
                  setPreviewResult(null);
                }}
                placeholder="https://github.com/owner/repo/tree/main/... 或 github:owner/repo/path 或直链"
                className="w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
              />
              <span className="block text-[11px] text-[#8a8880]">
                支持 GitHub 仓库/目录/文件、W3C DTCG .resolver.json / .tokens.json、Shadcn CSS 与 DESIGN.md；如需持续同步上游更新，请使用「订阅管理」。
              </span>
            </label>
          )}

          {/* Optional category override + Parse CTA */}
          <div className="flex flex-wrap items-end justify-between gap-3 border-t border-black/[0.06] pt-3">
            <div className="w-full space-y-1 sm:w-64">
              <span className="text-[11px] font-medium text-[#57554e]">统一归入分类（可选）</span>
              <StudioSelect
                size="md"
                value={categoryOverride}
                onChange={(e) => {
                  setCategoryOverride(e.target.value);
                  setPreviewResult(null);
                }}
                className="h-8 rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 text-[12px]"
              >
                <option value="">自动识别分类</option>
                {DESIGN_SYSTEM_CATEGORIES.map((c) => (
                  <option key={c.id} value={c.label}>
                    {c.label}
                  </option>
                ))}
              </StudioSelect>
            </div>

            <button
              type="button"
              disabled={!canParse || parsing || importing}
              onClick={() => void handleParsePreview()}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-black/[0.16] bg-[#faf9f6] px-3.5 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.32] hover:bg-white disabled:opacity-45"
            >
              {parsing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              <span>{parsing ? '解析中...' : '解析并预览'}</span>
            </button>
          </div>

          {error && (
            <div className="flex items-center gap-1.5 rounded-[7px] border border-red-200 bg-red-50 px-3 py-2 text-[11.5px] text-red-700">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{t(error)}</span>
            </div>
          )}

          {/* Parsed Preview Results */}
          {previewResult && previewResult.drafts.length > 0 && (
            <div className="space-y-2.5 rounded-[9px] border border-black/[0.09] bg-[#fcfbf9] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-[#181715]">
                    已识别 {previewResult.drafts.length} 套设计规范
                  </span>
                  <span className="rounded bg-[#f4f3ef] px-2 py-0.5 text-[10.5px] text-[#57554e]">
                    {t(FORMAT_LABELS[previewResult.detectedFormat] || previewResult.detectedFormat)}
                  </span>
                </div>
                {previewResult.drafts.length > 1 && (
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedSet(
                        selectedSet.size === previewResult.drafts.length
                          ? new Set()
                          : new Set(previewResult.drafts.map((_, i) => i))
                      )
                    }
                    className="text-[11px] text-[#57554e] hover:text-[#181715] hover:underline"
                  >
                    {selectedSet.size === previewResult.drafts.length ? '取消全选' : '全选'}
                  </button>
                )}
              </div>

              {previewResult.warnings.length > 0 && (
                <div className="rounded-[6px] border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                  {previewResult.warnings.map((w) => t(w)).join(isEn ? '; ' : '；')}
                </div>
              )}

              <div className="thin-scroll max-h-56 space-y-1.5 overflow-y-auto p-1">
                {previewResult.drafts.map((d: ParsedImportDesignSystemDraft, idx: number) => {
                  const checked = selectedSet.has(idx);
                  return (
                    <label
                      key={`${d.name}-${idx}`}
                      className={`flex cursor-pointer items-center justify-between gap-3 rounded-[8px] border px-3 py-2 transition ${
                        checked
                          ? 'border-[#181715] bg-white'
                          : 'border-black/[0.08] bg-white/60 opacity-70'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedSet((prev) => {
                              const next = new Set(prev);
                              if (next.has(idx)) next.delete(idx);
                              else next.add(idx);
                              return next;
                            })
                          }
                          className="rounded accent-[#181715]"
                        />
                        <div className="flex shrink-0 items-center gap-1">
                          <span
                            className="h-3 w-3 rounded-full border border-black/15"
                            style={{ background: d.swatch.accent }}
                          />
                          <span
                            className="h-3 w-3 rounded-full border border-black/15"
                            style={{ background: d.swatch.bg }}
                          />
                          <span
                            className="h-3 w-3 rounded-full border border-black/15"
                            style={{ background: d.swatch.ink }}
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="truncate font-medium text-[#181715]"><RawText>{d.name}</RawText></div>
                          <div className="truncate text-[11px] text-[#8a8880]">
                            <RawText>{localizeDesignSystemDescription(d.description, locale)}</RawText>
                          </div>
                        </div>
                      </div>
                      <span className="shrink-0 rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10.5px] text-[#57554e]">
                        <RawText>{t(d.category)}</RawText>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-black/[0.06] bg-[#faf9f6] px-5 py-3">
          <button
            type="button"
            disabled={parsing || importing}
            onClick={onClose}
            className="rounded-[7px] border border-black/[0.1] bg-white px-3.5 py-1.5 text-[12px] text-[#57554e] hover:bg-[#f4f3ef]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!previewResult || selectedSet.size === 0 || importing}
            onClick={() => void handleConfirmImport()}
            className="inline-flex items-center gap-1.5 rounded-[7px] border border-transparent bg-[#181715] px-4 py-1.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-40"
          >
            {importing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            <span>
              {importing
                ? '正在导入...'
                : `确认导入${selectedSet.size > 0 ? ` (${selectedSet.size} 套)` : ''}`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};

// ============================================================================
// 3. Design System Subscriptions Management Modal
// ============================================================================

export const DesignSystemSubscriptionsModal: React.FC<{
  open: boolean;
  subscriptions: DesignSystemSubscriptionRecord[];
  canWriteDesignSystem?: boolean;
  defaultGuideOpen?: boolean;
  onSubscriptionsChanged: (
    subscriptions: DesignSystemSubscriptionRecord[],
    catalog?: AssetCatalog,
    notice?: string
  ) => void;
  onRequireAuth?: () => void;
  onClose: () => void;
}> = ({
  open,
  subscriptions,
  canWriteDesignSystem = true,
  defaultGuideOpen = false,
  onSubscriptionsChanged,
  onRequireAuth,
  onClose,
}) => {
  const { locale, isEn, t, localizeNode } = useI18n();
  const sampleFeedJson = isEn ? SAMPLE_SUBSCRIPTION_FEED_JSON_EN : SAMPLE_SUBSCRIPTION_FEED_JSON;
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [categoryOverride, setCategoryOverride] = useState('');
  const [autoSync, setAutoSync] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [savingEditId, setSavingEditId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState({
    name: '',
    url: '',
    categoryOverride: '',
    autoSync: false,
  });
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(defaultGuideOpen);
  const [copiedSample, setCopiedSample] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const guideButtonId = useId();
  const guidePanelId = useId();
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pickedExampleUrlRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const busy = Boolean(submitting || syncingId || syncingAll || savingEditId || deletingId);
  const subscribedExampleSet = useMemo(() => {
    const set = new Set<string>();
    for (const ex of EXAMPLE_SUBSCRIPTION_SOURCES) {
      if (subscriptions.some((sub) => doesSubscriptionUrlMatchExample(sub.url, ex, 'subscribed'))) {
        set.add(ex.url);
      }
    }
    return set;
  }, [subscriptions]);

  useEffect(() => {
    if (
      pickedExampleUrlRef.current &&
      url === pickedExampleUrlRef.current &&
      subscribedExampleSet.has(pickedExampleUrlRef.current)
    ) {
      pickedExampleUrlRef.current = null;
      setUrl('');
    }
  }, [subscribedExampleSet, url]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setError(null);
      setEditingId(null);
      setConfirmRemoveId(null);
      setGuideOpen(defaultGuideOpen);
      setCopiedSample(false);
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, busy, onClose, defaultGuideOpen]);

  if (!open) return null;

  const handleCopySample = async () => {
    const ok = await copyTextToClipboard(sampleFeedJson);
    if (!mountedRef.current) return;
    if (ok) {
      setCopiedSample(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        if (mountedRef.current) setCopiedSample(false);
      }, 1800);
    } else {
      setCopiedSample(false);
      setGuideOpen(true);
      setError('当前浏览器环境限制自动写入剪贴板，已展开下方 JSON 模板供手动复制');
    }
  };

  const handleAddSubscription = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim() || busy || !canWriteDesignSystem) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/assets/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: url.trim(),
          name: name.trim() || undefined,
          categoryOverride: categoryOverride.trim() || undefined,
          autoSync,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        result?: {
          subscription: DesignSystemSubscriptionRecord;
          created: DesignSystemCatalogItem[];
          warnings?: string[];
        };
        subscriptions?: DesignSystemSubscriptionRecord[];
        catalog?: AssetCatalog;
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setError('请先登录工作空间后再添加订阅');
        return;
      }
      if (!res.ok || !json?.subscriptions) {
        setError(json?.error || `添加订阅失败 (HTTP ${res.status})`);
        return;
      }
      const count = json.result?.created.length ?? 0;
      const warnSuffix =
        json.result?.warnings && json.result.warnings.length > 0
          ? `（${json.result.warnings[0]}）`
          : '';
      onSubscriptionsChanged(
        json.subscriptions,
        json.catalog,
        `已订阅「${json.result?.subscription.name || '规范源'}」，同步 ${count} 套设计规范${warnSuffix}`
      );
      pickedExampleUrlRef.current = null;
      setUrl('');
      setName('');
      setCategoryOverride('');
      setAutoSync(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常，添加订阅失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSyncOne = async (subId: string) => {
    if (busy || !canWriteDesignSystem) return;
    setSyncingId(subId);
    setError(null);
    try {
      const res = await fetch('/api/assets/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync', id: subId }),
      });
      const json = (await res.json().catch(() => null)) as {
        result?: {
          subscription: DesignSystemSubscriptionRecord;
          created: DesignSystemCatalogItem[];
          updated: DesignSystemCatalogItem[];
        };
        subscriptions?: DesignSystemSubscriptionRecord[];
        catalog?: AssetCatalog;
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        return;
      }
      if (!res.ok || !json?.subscriptions) {
        if (json?.subscriptions) {
          onSubscriptionsChanged(json.subscriptions);
        }
        setError(json?.error || `同步失败 (HTTP ${res.status})`);
        return;
      }
      const c = json.result?.created.length ?? 0;
      const u = json.result?.updated.length ?? 0;
      onSubscriptionsChanged(
        json.subscriptions,
        json.catalog,
        `已同步「${json.result?.subscription.name || '订阅源'}」（新增 ${c} 套，更新 ${u} 套）`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常，同步失败');
    } finally {
      setSyncingId(null);
    }
  };

  const handleSyncAll = async () => {
    if (busy || !canWriteDesignSystem || subscriptions.length === 0) return;
    setSyncingAll(true);
    setError(null);
    try {
      const res = await fetch('/api/assets/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync-all' }),
      });
      const json = (await res.json().catch(() => null)) as {
        results?: Array<{ ok: boolean; createdCount: number; updatedCount: number }>;
        subscriptions?: DesignSystemSubscriptionRecord[];
        catalog?: AssetCatalog;
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        return;
      }
      if (!res.ok || !json?.subscriptions) {
        setError(json?.error || `批量同步失败 (HTTP ${res.status})`);
        return;
      }
      const okCount = (json.results || []).filter((r) => r.ok).length;
      onSubscriptionsChanged(
        json.subscriptions,
        json.catalog,
        `已完成全部订阅同步（${okCount}/${json.subscriptions.length} 个订阅源成功）`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常，同步失败');
    } finally {
      setSyncingAll(false);
    }
  };

  const handleSaveEdit = async (subId: string) => {
    if (!canWriteDesignSystem || busy) return;
    setSavingEditId(subId);
    setError(null);
    try {
      const res = await fetch('/api/assets/subscriptions', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: subId,
          name: editDraft.name.trim(),
          url: editDraft.url.trim(),
          categoryOverride: editDraft.categoryOverride.trim(),
          autoSync: editDraft.autoSync,
          resync: true,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        subscriptions?: DesignSystemSubscriptionRecord[];
        catalog?: AssetCatalog;
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setError('请先登录工作空间后再编辑订阅');
        return;
      }
      if (!res.ok || !json?.subscriptions) {
        if (json?.subscriptions) {
          onSubscriptionsChanged(json.subscriptions);
        }
        setError(json?.error || `更新失败 (HTTP ${res.status})`);
        return;
      }
      setEditingId(null);
      onSubscriptionsChanged(json.subscriptions, json.catalog, '已更新并重新同步订阅源');
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常，更新失败');
    } finally {
      setSavingEditId(null);
    }
  };

  const handleDeleteSub = async (subId: string, removeItems: boolean) => {
    if (!canWriteDesignSystem || busy) return;
    setDeletingId(subId);
    setError(null);
    try {
      const res = await fetch(
        `/api/assets/subscriptions?id=${encodeURIComponent(subId)}&removeItems=${removeItems ? 'true' : 'false'}`,
        { method: 'DELETE' }
      );
      const json = (await res.json().catch(() => null)) as {
        subscriptions?: DesignSystemSubscriptionRecord[];
        catalog?: AssetCatalog;
        error?: string;
      } | null;
      if (res.status === 401) {
        onRequireAuth?.();
        setError('请先登录工作空间后再取消订阅');
        return;
      }
      if (!res.ok || !json?.subscriptions) {
        setError(json?.error || `取消订阅失败 (HTTP ${res.status})`);
        return;
      }
      setConfirmRemoveId(null);
      onSubscriptionsChanged(
        json.subscriptions,
        json.catalog,
        removeItems ? '已取消订阅并移除对应规范' : '已取消订阅，已同步规范保留为本地自建副本'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常，取消订阅失败');
    } finally {
      setDeletingId(null);
    }
  };

  return localizeNode(
    <div
      className="od-safe-modal-overlay fixed inset-0 z-50 grid place-items-center bg-black/35 p-3 sm:p-4"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设计规范订阅管理"
        onClick={(e) => e.stopPropagation()}
        className="od-modal-max-h flex max-h-[90vh] w-full min-w-0 max-w-[740px] flex-col overflow-hidden rounded-[10px] border border-black/[0.12] bg-white shadow-[0_18px_48px_rgba(24,23,21,0.16)]"
      >
        <div className="flex items-center justify-between gap-2 border-b border-black/[0.06] px-4 py-3 sm:px-5 sm:py-3.5">
          <div className="flex min-w-0 items-center gap-1.5 text-[14px] font-medium text-[#181715] sm:gap-2">
            <Rss className="h-4 w-4 shrink-0 text-[#57554e]" />
            <span className="min-w-0 truncate">
              {isEn ? (
                <>
                  <span className="sm:hidden">Subscriptions</span>
                  <span className="hidden sm:inline">Design System Subscriptions</span>
                </>
              ) : (
                '设计规范订阅'
              )}
            </span>
            <span className="shrink-0 font-mono text-[11.5px] text-[#8a8880]">{subscriptions.length}</span>
            <span className="inline-flex shrink-0">
              <InfoTip
                align="start"
                label="订阅机制说明"
                content="订阅远程 JSON 规范源、GitHub 仓库或子目录（支持 github:owner/repo/目录 及 /tree/、/blob/ 链接，自动扫描多品牌 DESIGN.md、CSS 主题与 W3C DTCG .resolver.json / .tokens.json）；支持手动一键同步或自动检查更新。"
              />
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {canWriteDesignSystem && subscriptions.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSyncAll()}
                className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.12] bg-[#faf9f6] px-2.5 text-[11.5px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-white disabled:opacity-45"
              >
                <RefreshCw className={`h-3 w-3 shrink-0 ${syncingAll ? 'animate-spin' : ''}`} />
                <span>{syncingAll ? '同步中...' : '全部同步'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              aria-label="关闭弹窗"
              className="shrink-0 rounded p-1 text-[#8a8880] hover:bg-black/[0.04] hover:text-[#181715] disabled:opacity-45"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="thin-scroll flex-1 space-y-4 overflow-y-auto p-5 text-[12px]">
          {canWriteDesignSystem && (
            <form
              onSubmit={handleAddSubscription}
              className="space-y-3 rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-3.5"
            >
              <div className="text-[12px] font-medium text-[#181715]">添加新订阅源</div>
              <div className="space-y-2">
                <input
                  required
                  value={url}
                  onChange={(e) => {
                    pickedExampleUrlRef.current = null;
                    setUrl(e.target.value);
                  }}
                  disabled={busy}
                  placeholder="订阅地址：github:owner/repo/目录、GitHub 仓库/tree/blob 链接、或 JSON/CSS/DESIGN.md 直链"
                  className="w-full rounded-[7px] border border-black/[0.12] bg-white px-3 py-2 text-[12px] text-[#181715] outline-none focus:border-black/[0.32]"
                />
                <div className="flex items-start gap-1.5 text-[11px] text-[#68665f]">
                  <span className="shrink-0 py-0.5 text-[#8a8880]">示例：</span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    {EXAMPLE_SUBSCRIPTION_SOURCES.map((ex) => {
                      const isSubscribed = subscribedExampleSet.has(ex.url);
                      const isSelected =
                        !isSubscribed && doesSubscriptionUrlMatchExample(url, ex, 'selected');
                      return (
                        <button
                          key={ex.url}
                          type="button"
                          disabled={busy || isSubscribed}
                          aria-pressed={!isSubscribed ? isSelected : undefined}
                          title={
                            isSubscribed
                              ? `${isEn ? 'Subscribed: ' : '已订阅：'}${t(ex.hint)}`
                              : `${t(ex.hint)}${isEn ? ` (${ex.url})` : `（${ex.url}）`}`
                          }
                          onClick={() => {
                            pickedExampleUrlRef.current = ex.url;
                            setUrl(ex.url);
                            setError(null);
                          }}
                          className={`inline-flex max-w-full items-center gap-1 rounded-[5px] border px-2 py-0.5 font-mono text-[10.5px] transition ${
                            isSubscribed
                              ? 'cursor-default border-emerald-200/90 bg-emerald-50/70 text-emerald-800'
                              : isSelected
                                ? 'border-[#181715] bg-white font-medium text-[#181715] disabled:opacity-45'
                                : 'border-black/[0.08] bg-white text-[#57554e] hover:border-black/[0.25] hover:text-[#181715] disabled:opacity-45'
                          }`}
                        >
                          {isSubscribed && <Check className="h-2.5 w-2.5 shrink-0 text-emerald-700" />}
                          <span className="truncate">{ex.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_200px_auto]">
                  <input
                    value={name}
                    maxLength={48}
                    onChange={(e) => setName(e.target.value)}
                    disabled={busy}
                    placeholder="订阅名称（可选，留空自动识别）"
                    className="h-8 min-w-0 rounded-[7px] border border-black/[0.1] bg-white px-3 text-[12px] text-[#181715] outline-none focus:border-black/[0.3]"
                  />
                  <StudioSelect
                    size="md"
                    value={categoryOverride}
                    onChange={(e) => setCategoryOverride(e.target.value)}
                    disabled={busy}
                    className="h-8 rounded-[7px] border border-black/[0.1] bg-white px-2.5 text-[12px]"
                  >
                    <option value="">跟随源分类</option>
                    {DESIGN_SYSTEM_CATEGORIES.map((c) => (
                      <option key={c.id} value={c.label}>
                        {c.label}
                      </option>
                    ))}
                  </StudioSelect>
                  <button
                    type="submit"
                    disabled={!url.trim() || busy}
                    className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[7px] border border-transparent bg-[#181715] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-45"
                  >
                    {submitting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Rss className="h-3.5 w-3.5" />
                    )}
                    <span>{submitting ? '同步中...' : '添加并同步'}</span>
                  </button>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#57554e] select-none">
                  <input
                    type="checkbox"
                    checked={autoSync}
                    disabled={busy}
                    onChange={(e) => setAutoSync(e.target.checked)}
                    className="rounded border-black/20 accent-[#181715]"
                  />
                  <span>开启自动同步（进入工作区且距上次同步超 6 小时时自动检查更新）</span>
                </label>
              </div>
            </form>
          )}

          {error && (
            <div className="flex items-center justify-between rounded-[7px] border border-red-200 bg-red-50 px-3 py-2 text-[11.5px] text-red-700">
              <span className="flex items-center gap-1.5">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{t(error)}</span>
              </span>
              <button
                type="button"
                onClick={() => setError(null)}
                aria-label="关闭错误提示"
                className="text-red-500"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Subscription List */}
          {subscriptions.length === 0 ? (
            <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#fcfbf9] px-5 py-8 text-center text-[#8a8880]">
              <Rss className="mx-auto h-5 w-5 text-[#a2a19b]" />
              <div className="mt-2 text-[12.5px] font-medium text-[#3d3c37]">暂无已订阅的设计规范源</div>
              <p className="mt-1 text-[11.5px] leading-relaxed">
                {isEn ? (
                  <>
                    Subscribe to a team-hosted JSON catalog, a GitHub design-system repository, or export any system as a{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      .json
                    </code>{' '}
                    package to host as a shared feed.
                  </>
                ) : (
                  <>
                    可订阅团队自托管的 JSON 规范目录、GitHub 设计系统仓库，或从任意规范详情页导出{' '}
                    <code className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10.5px] text-[#57554e]">
                      .json
                    </code>{' '}
                    包部署为团队共享源。
                  </>
                )}
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {subscriptions.map((sub) => {
                const isEditing = editingId === sub.id;
                const isRemoving = confirmRemoveId === sub.id;
                const isSyncing = syncingId === sub.id;
                const isSavingEdit = savingEditId === sub.id;
                const isDeleting = deletingId === sub.id;
                return (
                  <div
                    key={sub.id}
                    className="rounded-[9px] border border-black/[0.09] bg-white p-3.5"
                  >
                    {isEditing ? (
                      <div className="space-y-2">
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <input
                            value={editDraft.name}
                            disabled={isSavingEdit}
                            onChange={(e) => setEditDraft({ ...editDraft, name: e.target.value })}
                            placeholder="订阅名称"
                            className="rounded-[6px] border border-black/[0.12] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] outline-none focus:bg-white"
                          />
                          <StudioSelect
                            size="md"
                            value={editDraft.categoryOverride}
                            disabled={isSavingEdit}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, categoryOverride: e.target.value })
                            }
                            className="rounded-[6px] border border-black/[0.12] bg-[#faf9f6] px-2.5 py-1.5 text-[12px]"
                          >
                            <option value="">跟随源分类</option>
                            {DESIGN_SYSTEM_CATEGORIES.map((c) => (
                              <option key={c.id} value={c.label}>
                                {c.label}
                              </option>
                            ))}
                          </StudioSelect>
                        </div>
                        <input
                          value={editDraft.url}
                          disabled={isSavingEdit}
                          onChange={(e) => setEditDraft({ ...editDraft, url: e.target.value })}
                          placeholder="订阅地址"
                          className="w-full rounded-[6px] border border-black/[0.12] bg-[#faf9f6] px-2.5 py-1.5 font-mono text-[11px] outline-none focus:bg-white"
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#57554e] select-none">
                            <input
                              type="checkbox"
                              checked={editDraft.autoSync}
                              disabled={isSavingEdit}
                              onChange={(e) =>
                                setEditDraft({ ...editDraft, autoSync: e.target.checked })
                              }
                              className="rounded border-black/20 accent-[#181715]"
                            />
                            <span>自动检查更新</span>
                          </label>
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isSavingEdit}
                              onClick={() => setEditingId(null)}
                              className="shrink-0 whitespace-nowrap rounded-[6px] border border-black/[0.1] px-2.5 py-1 text-[11.5px] text-[#68665f] disabled:opacity-45"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={isSavingEdit || !editDraft.url.trim()}
                              onClick={() => void handleSaveEdit(sub.id)}
                              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-transparent bg-[#181715] px-3 py-1 text-[11.5px] font-medium text-white disabled:opacity-45"
                            >
                              {isSavingEdit && <Loader2 className="h-3 w-3 animate-spin" />}
                              <span>{isSavingEdit ? '保存中...' : '保存并同步'}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-[#181715]">
                                <RawText>{sub.name}</RawText>
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${
                                  sub.status === 'error'
                                    ? 'bg-red-50 text-red-700'
                                    : 'bg-emerald-50 text-emerald-700'
                                }`}
                              >
                                {sub.status === 'error' ? '同步失败' : `${sub.itemCount} 套规范`}
                              </span>
                              {sub.autoSync && (
                                <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] whitespace-nowrap text-sky-800">
                                  自动同步
                                </span>
                              )}
                              {sub.categoryOverride && (
                                <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] whitespace-nowrap text-[#57554e]">
                                  {isEn
                                    ? `Category: ${t(sub.categoryOverride)}`
                                    : `归类：${sub.categoryOverride}`}
                                </span>
                              )}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-[#8a8880]">
                              <span className="truncate font-mono" title={sub.url}>
                                <RawText>{extractSourceDisplayHost(sub.url) || sub.url}</RawText>
                              </span>
                              <span>·</span>
                              <span>{formatRelativeSyncTime(sub.lastSyncedAt, locale)}</span>
                              {/^https?:\/\//i.test(sub.url) && (
                                <a
                                  href={sub.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label="打开订阅源地址"
                                  title={sub.url}
                                  className="inline-flex items-center gap-0.5 text-[#57554e] hover:text-[#181715]"
                                >
                                  <ExternalLink className="h-2.5 w-2.5" />
                                </a>
                              )}
                            </div>
                            {sub.lastError && (
                              <div className="mt-1.5 rounded bg-red-50 px-2 py-1 text-[11px] text-red-700">
                                {t(sub.lastError)}
                              </div>
                            )}
                          </div>

                          {canWriteDesignSystem && !isRemoving && (
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleSyncOne(sub.id)}
                                className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.1] bg-white px-2.5 text-[11.5px] text-[#3d3c37] transition hover:border-black/[0.25] hover:text-[#181715] disabled:opacity-45"
                              >
                                <RefreshCw className={`h-3 w-3 ${isSyncing ? 'animate-spin' : ''}`} />
                                <span>{isSyncing ? '同步中' : '同步'}</span>
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setEditingId(sub.id);
                                  setEditDraft({
                                    name: sub.name,
                                    url: sub.url,
                                    categoryOverride: sub.categoryOverride || '',
                                    autoSync: Boolean(sub.autoSync),
                                  });
                                }}
                                title="编辑订阅源"
                                aria-label="编辑订阅源"
                                className="grid h-7 w-7 place-items-center rounded-[6px] border border-black/[0.08] text-[#68665f] hover:border-black/[0.25] hover:text-[#181715] disabled:opacity-45"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => setConfirmRemoveId(sub.id)}
                                title="取消订阅"
                                aria-label="取消订阅"
                                className="grid h-7 w-7 place-items-center rounded-[6px] border border-black/[0.08] text-[#68665f] hover:border-red-300 hover:text-red-600 disabled:opacity-45"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          )}
                        </div>

                        {isRemoving && (
                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[7px] border border-red-200 bg-red-50/70 px-3 py-2 text-[11px]">
                            <span className="text-red-800">
                              {isEn ? (
                                <>Unsubscribe &ldquo;<RawText>{sub.name}</RawText>&rdquo;:</>
                              ) : (
                                <>取消订阅「<RawText>{sub.name}</RawText>」：</>
                              )}
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                disabled={isDeleting}
                                onClick={() => void handleDeleteSub(sub.id, true)}
                                className="inline-flex items-center gap-1 rounded border border-transparent bg-red-600 px-2.5 py-1 font-medium text-white hover:bg-red-700 disabled:opacity-45"
                              >
                                {isDeleting && <Loader2 className="h-3 w-3 animate-spin" />}
                                <span>取消并移除规范</span>
                              </button>
                              <button
                                type="button"
                                disabled={isDeleting}
                                onClick={() => void handleDeleteSub(sub.id, false)}
                                className="rounded border border-black/[0.14] bg-white px-2.5 py-1 text-[#181715] hover:bg-[#faf9f6] disabled:opacity-45"
                              >
                                仅取消（保留本地副本）
                              </button>
                              <button
                                type="button"
                                disabled={isDeleting}
                                onClick={() => setConfirmRemoveId(null)}
                                className="rounded border border-transparent px-1.5 py-1 text-[#68665f] disabled:opacity-45"
                              >
                                返回
                              </button>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Collapsible Format Guide & Sample Feed JSON */}
          <div className="overflow-hidden rounded-[8px] border border-black/[0.08] bg-[#faf9f6]">
            <div className="flex items-center justify-between gap-2 px-3.5 py-2">
              <button
                id={guideButtonId}
                type="button"
                aria-expanded={guideOpen}
                aria-controls={guideOpen ? guidePanelId : undefined}
                onClick={() => setGuideOpen((prev) => !prev)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11.5px] font-medium text-[#57554e] transition hover:text-[#181715]"
              >
                <ChevronRight
                  className={`h-3.5 w-3.5 shrink-0 text-[#8a8880] transition-transform ${
                    guideOpen ? 'rotate-90' : ''
                  }`}
                />
                <span className="truncate">查看支持的订阅源格式与自建 JSON 模板</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopySample()}
                className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-black/[0.1] bg-white px-2 py-0.5 text-[10.5px] text-[#3d3c37] transition hover:border-black/[0.25]"
              >
                {copiedSample ? (
                  <Check className="h-3 w-3 text-emerald-700" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                <span>{copiedSample ? '已复制模板' : '复制 JSON 模板'}</span>
              </button>
            </div>
            {guideOpen && (
              <div
                id={guidePanelId}
                role="region"
                aria-labelledby={guideButtonId}
                className="space-y-2 border-t border-black/[0.06] bg-white p-3.5 text-[11px] text-[#68665f]"
              >
                {isEn ? (
                  <ul className="list-disc space-y-1 pl-4">
                    <li>
                      <strong>HiDesign / OpenDesign Catalog JSON</strong>: Remote JSON with a{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        designSystems
                      </code>{' '}
                      array supporting inline or relative{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        tokens.css
                      </code>{' '}
                      and{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        DESIGN.md
                      </code>
                      .
                    </li>
                    <li>
                      <strong>GitHub Repo / Directory / File</strong>: Supports{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        github:owner/repo
                      </code>
                      , subdirectory shorthands,{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        /tree/
                      </code>{' '}
                      and{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        /blob/
                      </code>{' '}
                      URLs, or{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        raw.githubusercontent.com
                      </code>{' '}
                      links, auto-scanning multi-brand directories.
                    </li>
                    <li>
                      <strong>Single or Bundled Spec Files</strong>: Supports W3C Design Tokens (
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        .tokens.json
                      </code>
                      ,{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        .resolver.json
                      </code>
                      ), Shadcn / CSS (
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        tokens.css
                      </code>
                      ), or direct{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        DESIGN.md
                      </code>{' '}
                      links.
                    </li>
                  </ul>
                ) : (
                  <ul className="list-disc space-y-1 pl-4">
                    <li>
                      <strong>HiDesign / OpenDesign 目录 JSON</strong>：包含{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        designSystems
                      </code>{' '}
                      数组的远程 JSON，支持内联或相对路径引用{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        tokens.css
                      </code>{' '}
                      与{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        DESIGN.md
                      </code>
                      。
                    </li>
                    <li>
                      <strong>GitHub 仓库 / 目录 / 文件</strong>：支持{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        github:owner/repo
                      </code>
                      、子目录简写、仓库{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        /tree/
                      </code>{' '}
                      与{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        /blob/
                      </code>{' '}
                      链接或{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        raw.githubusercontent.com
                      </code>{' '}
                      直链，自动扫描目录下多套规范。
                    </li>
                    <li>
                      <strong>单套或组合规范文件</strong>：支持 W3C Design Tokens (
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        .tokens.json
                      </code>
                      、
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        .resolver.json
                      </code>
                      )、Shadcn / CSS (
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        tokens.css
                      </code>
                      ) 或{' '}
                      <code className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[10.5px] text-[#3d3c37]">
                        DESIGN.md
                      </code>{' '}
                      直链。
                    </li>
                  </ul>
                )}
                <pre
                  data-studio-dark-zone="true"
                  className="thin-scroll max-h-40 overflow-auto rounded-[6px] bg-[#181715] p-3 font-mono text-[10.5px] leading-relaxed text-[#e7e5df]"
                >
                  {sampleFeedJson}
                </pre>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end border-t border-black/[0.06] bg-[#faf9f6] px-5 py-3">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-[7px] border border-black/[0.1] bg-white px-4 py-1.5 text-[12px] text-[#3d3c37] hover:bg-[#f4f3ef] disabled:opacity-45"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
};
