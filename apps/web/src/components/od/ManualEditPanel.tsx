'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowUp,
  ArrowUpLeft,
  Check,
  ChevronRight,
  Copy,
  Figma,
  Image as ImageIcon,
  Layers,
  Link2,
  MessageSquareQuote,
  MoveVertical,
  Package,
  Palette,
  Plus,
  Redo2,
  RotateCcw,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import {
  dehydrateSandboxRuntimeDomHtml,
  extractInsertableDsComponents,
  extractSemanticCssTokens,
  tokenizeHtmlColorsAgainstTokensCss,
  type WorkspaceBrandAssetRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import { buildFigmaResourceVectorLookup } from '../../lib/parentResourceCache';
import {
  buildFigmaPasteableSvgFromTarget,
  type ManualEditHierarchyItem,
  type ManualEditPatch,
  type ManualEditPatchTargetMeta,
  type ManualEditStyles,
  type ManualEditTarget,
  type ManualEditTextSegment,
} from '@hidesign/open-design-kit/edit-mode';
import { copyTextToClipboard } from '../../lib/clipboard';
import { InfoTip } from './InfoTip';
import { StudioSelect } from './StudioSelect';
import { RawText, useI18n } from '../../lib/i18n';

interface ManualEditPanelProps {
  target: ManualEditTarget | null;
  selectedIds?: string[];
  tokensCss?: string;
  componentsHtml?: string;
  brandAssets?: WorkspaceBrandAssetRecord[];
  workspaceResources?: readonly WorkspaceResourceRecord[];
  flowReorderMode?: boolean;
  onToggleFlowReorderMode?: (enabled: boolean) => void;
  onOpenBrandAssetsModal?: () => void;
  onOpenResourceDrawer?: () => void;
  onSaveElementToResourceLibrary?: (input: {
    kind: 'vector' | 'component';
    name: string;
    textContent: string;
  }) => Promise<void>;
  onNotify?: (msg: string) => void;
  contextKey?: string;
  historyRev?: number;
  onPreviewStyles: (id: string, styles: Partial<ManualEditStyles>) => void;
  onPreviewText: (id: string, value: string) => void;
  onPreviewTextSegment?: (id: string, segmentIndex: number, value: string) => void;
  onPreviewImage?: (id: string, src: string, alt: string) => void;
  onPreviewAttributes?: (id: string, attributes: Record<string, string>) => void;
  onApplyPatch: (patch: ManualEditPatch, summary: string, contextKey?: string) => void;
  onApplyPatches?: (patches: ManualEditPatch[], summary: string, contextKey?: string) => void;
  onSelectTargetById?: (id: string) => void;
  onHoverTargetById?: (id: string | null) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  bottomSplitBelowLg?: boolean;
  onRegisterFlush?: (fn: (() => void) | null) => void;
  onQuoteToChat: (target: ManualEditTarget) => void;
  onClose: () => void;
}

const AUTO_SAVE_DEBOUNCE_MS = 320;

export type AutoSaveScheduleSource = 'default' | 'range' | 'color' | 'field';

export interface AutoSaveGestureGate {
  isGestureActive: () => boolean;
  isColorGestureActive: () => boolean;
  beginRangeGesture: () => void;
  endRangeGesture: () => void;
  beginColorGesture: () => void;
  endColorGesture: () => void;
  schedule: (immediate?: boolean, source?: AutoSaveScheduleSource) => void;
  flush: () => void;
  cancelTimer: () => void;
}

export function createAutoSaveGestureGate(opts: {
  debounceMs?: number;
  colorIdleMs?: number;
  onPending?: () => void;
  onFlush: () => void;
}): AutoSaveGestureGate {
  const debounceMs = opts.debounceMs ?? AUTO_SAVE_DEBOUNCE_MS;
  const colorIdleMs = opts.colorIdleMs;
  let rangeActive = false;
  let colorActive = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cancelTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    rangeActive = false;
    colorActive = false;
    cancelTimer();
    opts.onFlush();
  };

  return {
    isGestureActive: () => rangeActive || colorActive,
    isColorGestureActive: () => colorActive,
    beginRangeGesture: () => {
      rangeActive = true;
      colorActive = false;
      cancelTimer();
    },
    endRangeGesture: () => {
      if (!rangeActive && !timer) {
        opts.onFlush();
        return;
      }
      rangeActive = false;
      cancelTimer();
      opts.onFlush();
    },
    beginColorGesture: () => {
      colorActive = true;
      cancelTimer();
    },
    endColorGesture: () => {
      colorActive = false;
      cancelTimer();
      opts.onFlush();
    },
    schedule: (immediate = false, source: AutoSaveScheduleSource = 'default') => {
      cancelTimer();
      if (immediate) {
        rangeActive = false;
        colorActive = false;
        opts.onFlush();
        return;
      }
      if (source === 'field' && colorActive) {
        // Interacting with a non-color text/number field ends any unblurred macOS OS color-panel session
        colorActive = false;
      }
      opts.onPending?.();
      if (rangeActive) {
        // Defer auto-save strictly until pointer release on range sliders
        return;
      }
      if (colorActive) {
        if (typeof colorIdleMs === 'number' && colorIdleMs > 0) {
          timer = setTimeout(() => {
            timer = null;
            colorActive = false;
            if (!rangeActive) opts.onFlush();
          }, colorIdleMs);
        }
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (rangeActive || colorActive) return;
        opts.onFlush();
      }, debounceMs);
    },
    flush,
    cancelTimer,
  };
}

interface ColorSwatchInputProps {
  value: string;
  onScrubColor: (hex: string) => void;
  onBeginGesture: () => void;
  onEndGesture: () => void;
}

const ColorSwatchInput: React.FC<ColorSwatchInputProps> = ({
  value,
  onScrubColor,
  onBeginGesture,
  onEndGesture,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const endRef = useRef(onEndGesture);
  endRef.current = onEndGesture;

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const onNativeChange = () => {
      endRef.current();
    };
    el.addEventListener('change', onNativeChange);
    return () => el.removeEventListener('change', onNativeChange);
  }, []);

  return (
    <input
      ref={inputRef}
      type="color"
      value={value}
      onPointerDown={onBeginGesture}
      onClick={onBeginGesture}
      onChange={(e) => onScrubColor(e.target.value)}
      onBlur={onEndGesture}
      className="h-4 w-4 shrink-0 cursor-pointer rounded-[4px]"
    />
  );
};

const LENGTH_STYLE_KEYS = new Set<keyof ManualEditStyles>([
  'fontSize',
  'borderRadius',
  'padding',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'margin',
  'marginTop',
  'marginRight',
  'marginBottom',
  'marginLeft',
  'gap',
  'width',
  'height',
  'minHeight',
]);

/**
 * Returns true if a CSS color value is effectively empty or fully transparent
 * (`transparent`, `rgba(..., 0)`, `hsla(..., 0)`, `rgb(... / 0%)`, `oklch(... / 0)`, `#rgba`/`#rrggbbaa` with 0 alpha).
 */
export function isTransparentCssColor(input: string | undefined): boolean {
  if (!input) return true;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed || trimmed === 'transparent' || trimmed === 'none') return true;
  if (/^#[0-9a-f]{4}$/i.test(trimmed) && trimmed[4] === '0') return true;
  if (/^#[0-9a-f]{8}$/i.test(trimmed) && trimmed.slice(7, 9) === '00') return true;
  const commaAlpha = trimmed.match(/^(?:rgba|hsla)\([^)]*,\s*([\d.]+%?)\s*\)$/);
  if (commaAlpha) {
    const raw = commaAlpha[1];
    const alpha = raw.endsWith('%') ? parseFloat(raw) / 100 : parseFloat(raw);
    return Number.isFinite(alpha) && alpha <= 0;
  }
  const slashAlpha = trimmed.match(/^[a-z]+\([^)]*\/\s*([\d.]+%?)\s*\)$/);
  if (slashAlpha) {
    const raw = slashAlpha[1];
    const alpha = raw.endsWith('%') ? parseFloat(raw) / 100 : parseFloat(raw);
    return Number.isFinite(alpha) && alpha <= 0;
  }
  return false;
}

/**
 * Converts a CSS color string to `#rrggbb` for `<input type="color">`.
 * Transparent or empty colors return `fallbackHex` instead of misleading `#000000`.
 */
export function rgbToHex(input: string | undefined, fallbackHex = '#ffffff'): string {
  if (isTransparentCssColor(input)) return fallbackHex;
  const trimmed = (input || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-f]{8}$/i.test(trimmed)) return trimmed.slice(0, 7).toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toLowerCase();
  }
  if (/^#[0-9a-f]{4}$/i.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toLowerCase();
  }
  const m = trimmed.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (!m) return fallbackHex;
  const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${hex(Number(m[1]))}${hex(Number(m[2]))}${hex(Number(m[3]))}`;
}

/**
 * Parses an element's raw inline `style="..."` attribute into a map of camelCase style properties
 * so resetting an element restores pre-existing inline styles instead of stripping them.
 */
export function parseInlineStyleMap(inlineStyleAttr: string | undefined): Partial<ManualEditStyles> {
  const out: Partial<ManualEditStyles> = {};
  if (!inlineStyleAttr) return out;
  for (const decl of inlineStyleAttr.split(';')) {
    const idx = decl.indexOf(':');
    if (idx < 0) continue;
    const rawKey = decl.slice(0, idx).trim().toLowerCase();
    const rawVal = decl.slice(idx + 1).trim();
    if (!rawKey || !rawVal) continue;
    const camel = rawKey.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
    (out as Record<string, string>)[camel] = rawVal;
  }
  return out;
}

/**
 * Safely parses CSS opacity preserving exact `0` without coercing falsy `0` back to `1`.
 */
export function parseOpacityValue(raw: string | undefined): number {
  if (raw === undefined || raw === null) return 1;
  const trimmed = String(raw).trim();
  if (!trimmed) return 1;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return 1;
  return Math.max(0, Math.min(1, num));
}

/**
 * Appends `px` to bare numeric tokens in CSS length properties (e.g. `"20"` -> `"20px"`,
 * `"12 16"` -> `"12px 16px"`) while preserving `rem`, `%`, `em`, `vw`, `vh`, `auto`, `calc()`, `var()`.
 */
export function normalizeCssLengthValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^(?:calc|clamp|min|max|var)\(/i.test(trimmed)) return trimmed;
  return trimmed
    .split(/\s+/)
    .map((tok) => {
      if (/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(tok)) {
        const clean = tok.endsWith('.') ? tok.slice(0, -1) : tok;
        return Number(clean) === 0 ? '0px' : `${clean}px`;
      }
      return tok;
    })
    .join(' ');
}

function isImeComposing(e: React.KeyboardEvent): boolean {
  return Boolean(e.nativeEvent.isComposing || e.keyCode === 229);
}

/**
 * Steps a numeric CSS value with ArrowUp/ArrowDown (`delta`, Shift = 10x).
 */
export function stepCssNumericValue(
  raw: string,
  delta: number,
  options?: { defaultUnit?: string; allowNegative?: boolean }
): string {
  const defaultUnit = options?.defaultUnit ?? 'px';
  const allowNegative = options?.allowNegative ?? false;
  const trimmed = raw.trim();
  const m = trimmed.match(/^(-?\d+(?:\.\d+)?)([a-z%]*)$/i);
  const baseNum = m ? Number(m[1]) : 0;
  const unit = m ? m[2] || defaultUnit : defaultUnit;
  let next = Math.round((baseNum + delta) * 100) / 100;
  if (!allowNegative && next < 0) next = 0;
  return unit ? `${next}${unit}` : String(next);
}

function normalizeOptionalColor(primary: string | undefined, computed: string | undefined): string {
  if (primary && primary.trim()) {
    return isTransparentCssColor(primary) ? '' : primary.trim();
  }
  if (computed && computed.trim() && !isTransparentCssColor(computed)) {
    return computed.trim();
  }
  return '';
}

function buildInitialStyles(target: ManualEditTarget): Partial<ManualEditStyles> {
  const cs = target.computedSummary;
  return {
    fontFamily: target.styles.fontFamily || '',
    fontSize: target.styles.fontSize || cs?.fontSize || '14px',
    fontWeight: target.styles.fontWeight || cs?.fontWeight || '400',
    color: target.styles.color || cs?.color || '#202020',
    textAlign: target.styles.textAlign || 'left',
    lineHeight: target.styles.lineHeight || cs?.lineHeight || '1.5',
    backgroundColor: normalizeOptionalColor(target.styles.backgroundColor, cs?.backgroundColor),
    opacity: target.styles.opacity !== undefined && target.styles.opacity !== '' ? target.styles.opacity : '1',
    borderRadius: target.styles.borderRadius || cs?.borderRadius || '0px',
    borderColor: normalizeOptionalColor(target.styles.borderColor, cs?.borderColor),
    borderStyle: target.styles.borderStyle || '',
    borderTopWidth: target.styles.borderTopWidth || '',
    borderRightWidth: target.styles.borderRightWidth || '',
    borderBottomWidth: target.styles.borderBottomWidth || '',
    borderLeftWidth: target.styles.borderLeftWidth || '',
    padding: target.styles.padding || cs?.padding || '',
    margin: target.styles.margin || cs?.margin || '',
    gap: target.styles.gap || '',
    flexDirection: target.styles.flexDirection || '',
    justifyContent: target.styles.justifyContent || '',
    alignItems: target.styles.alignItems || '',
    transform: target.styles.transform || '',
    display: target.styles.display || '',
  };
}

function canEditTargetText(target: ManualEditTarget): boolean {
  if (typeof target.canEditText === 'boolean') return target.canEditText;
  return target.kind === 'text' || target.kind === 'link';
}

interface ElementBaseline {
  id: string;
  tagName: string;
  className: string;
  kind: ManualEditTarget['kind'];
  canEditText: boolean;
  text: string;
  textSegments: ManualEditTextSegment[];
  initialText?: string;
  initialTextSegments?: Record<number, string>;
  initialInlineStyles?: Record<string, string>;
  initialAttributes?: Record<string, string>;
  itemKey?: ManualEditTarget['itemKey'];
  href: string;
  src: string;
  alt: string;
  placeholder: string;
  styles: Partial<ManualEditStyles>;
  inlineStyles: Partial<ManualEditStyles>;
}

interface PendingDraft {
  contextKey?: string;
  target: ManualEditTarget;
  batchTargetIds?: string[];
  styles: Partial<ManualEditStyles>;
  hasTextChange: boolean;
  textVal: string;
  segmentChanges: Record<number, string>;
  hasHrefChange: boolean;
  hrefVal: string;
  hasImageChange: boolean;
  srcVal: string;
  altVal: string;
  hasPlaceholderChange: boolean;
  placeholderVal: string;
}

function segmentsToRecord(segments: ManualEditTextSegment[] | undefined): Record<number, string> {
  const out: Record<number, string> = {};
  if (!segments) return out;
  for (const seg of segments) {
    out[seg.slot] = seg.text;
  }
  return out;
}

function buildPatchMeta(
  t: ManualEditTarget,
  base: ElementBaseline | null
): ManualEditPatchTargetMeta {
  const initTxt = t.initialText ?? base?.initialText ?? (base?.text || undefined);
  const initSegs = t.initialTextSegments ?? base?.initialTextSegments;
  const initStyles = t.initialInlineStyles ?? base?.initialInlineStyles;
  const initAttrs = t.initialAttributes ?? base?.initialAttributes;
  const itemKey = t.itemKey ?? base?.itemKey;
  return {
    tagName: t.tagName,
    ...(t.className?.trim() ? { className: t.className.trim() } : {}),
    ...(initTxt ? { beforeText: initTxt } : {}),
    ...(initSegs && Object.keys(initSegs).length > 0 ? { beforeSegments: initSegs } : {}),
    ...(initStyles && Object.keys(initStyles).length > 0 ? { beforeStyles: initStyles } : {}),
    ...(initAttrs && Object.keys(initAttrs).length > 0 ? { beforeAttrs: initAttrs } : {}),
    ...(itemKey ? { itemKey } : {}),
  };
}

function buildBaseline(t: ManualEditTarget): ElementBaseline {
  const segs = t.fields?.textSegments ? t.fields.textSegments.map((s) => ({ ...s })) : [];
  return {
    id: t.id,
    tagName: t.tagName,
    className: t.className || '',
    kind: t.kind,
    canEditText: canEditTargetText(t),
    text: t.fields?.text ?? t.text ?? '',
    textSegments: segs,
    initialText: t.initialText ?? (t.fields?.text ?? t.text ?? undefined),
    initialTextSegments:
      t.initialTextSegments ?? (segs.length >= 2 ? segmentsToRecord(segs) : undefined),
    initialInlineStyles: t.initialInlineStyles,
    initialAttributes: t.initialAttributes,
    itemKey: t.itemKey,
    href: t.fields?.href ?? t.attributes?.href ?? '',
    src: t.fields?.src ?? t.attributes?.src ?? '',
    alt: t.fields?.alt ?? t.attributes?.alt ?? '',
    placeholder: t.fields?.placeholder ?? t.attributes?.placeholder ?? '',
    styles: buildInitialStyles(t),
    inlineStyles: parseInlineStyleMap(t.attributes?.style),
  };
}

export const ManualEditPanel: React.FC<ManualEditPanelProps> = React.memo(({
  target,
  selectedIds,
  tokensCss = '',
  componentsHtml = '',
  brandAssets = [],
  workspaceResources = [],
  flowReorderMode = false,
  onToggleFlowReorderMode,
  onOpenBrandAssetsModal,
  onOpenResourceDrawer,
  onSaveElementToResourceLibrary,
  onNotify,
  contextKey,
  historyRev = 0,
  onPreviewStyles,
  onPreviewText,
  onPreviewTextSegment,
  onPreviewImage,
  onPreviewAttributes,
  onApplyPatch,
  onApplyPatches,
  onSelectTargetById,
  onHoverTargetById,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
  bottomSplitBelowLg = false,
  onRegisterFlush,
  onQuoteToChat,
  onClose,
}) => {
  const { locale, isEn, localizeNode } = useI18n();
  const isEnRef = useRef(isEn);
  isEnRef.current = isEn;
  const [copiedFigmaSvg, setCopiedFigmaSvg] = useState(false);
  const [savingToLibrary, setSavingToLibrary] = useState(false);
  const [insertPos, setInsertPos] = useState<'after' | 'inside' | 'before'>('after');
  const semanticTokens = useMemo(() => extractSemanticCssTokens(tokensCss), [tokensCss]);
  const figmaTokenValues = useMemo(() => {
    const map: Record<string, string> = {};
    if (tokensCss) {
      const declRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+);?/g;
      let m: RegExpExecArray | null;
      while ((m = declRe.exec(tokensCss)) !== null) {
        const name = m[1].trim();
        const val = m[2].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
        if (name && val && !(name in map)) {
          map[name] = val;
        }
      }
    }
    for (const c of semanticTokens.colors) map[c.cssVar] = c.resolvedHex;
    for (const r of semanticTokens.radii) map[r.cssVar] = r.rawValue;
    for (const f of semanticTokens.fonts) map[f.cssVar] = f.rawValue;
    return map;
  }, [tokensCss, semanticTokens]);
  const resolveSwatchHex = useCallback(
    (rawVal: string | undefined, fallbackHex: string): string => {
      const trimmed = (rawVal || '').trim();
      if (trimmed.startsWith('var(')) {
        const matched = semanticTokens.colors.find((tk) => tk.varExpr === trimmed);
        if (matched?.resolvedHex) return matched.resolvedHex;
      }
      return rgbToHex(rawVal, fallbackHex);
    },
    [semanticTokens.colors]
  );
  const insertableComponents = useMemo(
    () => extractInsertableDsComponents(componentsHtml, locale),
    [componentsHtml, locale]
  );
  const effectiveSelectedIds = useMemo(() => {
    if (!target) return [];
    if (selectedIds && selectedIds.length > 1) {
      return selectedIds.includes(target.id) ? selectedIds : [...selectedIds, target.id];
    }
    return [target.id];
  }, [target, selectedIds]);
  const isMultiSelect = effectiveSelectedIds.length > 1;
  const [textVal, setTextVal] = useState(() => (target ? (target.fields?.text ?? target.text ?? '') : ''));
  const [segmentVals, setSegmentVals] = useState<Record<number, string>>(
    () => segmentsToRecord(target?.fields?.textSegments)
  );
  const [hrefVal, setHrefVal] = useState(() => (target ? (target.fields?.href ?? target.attributes?.href ?? '') : ''));
  const [srcVal, setSrcVal] = useState(() => (target ? (target.fields?.src ?? target.attributes?.src ?? '') : ''));
  const [altVal, setAltVal] = useState(() => (target ? (target.fields?.alt ?? target.attributes?.alt ?? '') : ''));
  const [placeholderVal, setPlaceholderVal] = useState(
    () => (target ? (target.fields?.placeholder ?? target.attributes?.placeholder ?? '') : '')
  );
  const [styles, setStyles] = useState<Partial<ManualEditStyles>>(() => (target ? buildInitialStyles(target) : {}));
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [modifiedSinceSelect, setModifiedSinceSelect] = useState(false);
  const [collapsedOnCompact, setCollapsedOnCompact] = useState(false);
  const wasTargetOpenRef = useRef<boolean>(Boolean(target));
  const [openingOverlayPassThrough, setOpeningOverlayPassThrough] = useState(false);

  useEffect(() => {
    const isOpen = Boolean(target);
    const wasOpen = wasTargetOpenRef.current;
    wasTargetOpenRef.current = isOpen;
    if (isOpen && !wasOpen) {
      setOpeningOverlayPassThrough(true);
      const timer = setTimeout(() => setOpeningOverlayPassThrough(false), 390);
      return () => clearTimeout(timer);
    }
    if (!isOpen) {
      setOpeningOverlayPassThrough(false);
    }
    return undefined;
  }, [target]);

  const panelRootRef = useRef<HTMLElement | null>(null);
  const selectionBaselineRef = useRef<ElementBaseline | null>(target ? buildBaseline(target) : null);
  const touchedStyleKeysRef = useRef<Set<keyof ManualEditStyles>>(new Set());
  const pendingRef = useRef<PendingDraft | null>(null);
  const prevTargetIdRef = useRef<string | null>(target?.id ?? null);
  const prevContextKeyRef = useRef<string | undefined>(contextKey);
  const prevHistoryRevRef = useRef<number>(historyRev);

  const callbacksRef = useRef({
    onPreviewStyles,
    onPreviewText,
    onPreviewTextSegment,
    onPreviewImage,
    onPreviewAttributes,
    onApplyPatch,
    onApplyPatches,
  });
  callbacksRef.current = {
    onPreviewStyles,
    onPreviewText,
    onPreviewTextSegment,
    onPreviewImage,
    onPreviewAttributes,
    onApplyPatch,
    onApplyPatches,
  };

  const commitPendingDraftBody = useCallback(() => {
    const draft = pendingRef.current;
    if (!draft) return;
    pendingRef.current = null;

    const t = draft.target;
    const base = selectionBaselineRef.current?.id === t.id ? selectionBaselineRef.current : null;
    const meta = buildPatchMeta(t, base);
    const patches: ManualEditPatch[] = [];
    const summaryParts: string[] = [];
    const allowText =
      canEditTargetText(t) &&
      !(base && base.textSegments.length >= 2 && !base.canEditText);

    if (t.kind === 'link') {
      if (draft.hasTextChange && allowText) {
        patches.push({ id: t.id, kind: 'set-link', text: draft.textVal, href: draft.hrefVal, meta });
        summaryParts.push(isEnRef.current ? `link (${t.tagName})` : `链接 (${t.tagName})`);
      } else if (draft.hasHrefChange) {
        patches.push({ id: t.id, kind: 'set-attributes', attributes: { href: draft.hrefVal }, meta });
        summaryParts.push(isEnRef.current ? `href (${t.tagName})` : `链接地址 (${t.tagName})`);
      }
    } else if (draft.hasTextChange && allowText) {
      patches.push({ id: t.id, kind: 'set-text', value: draft.textVal, meta });
      summaryParts.push(isEnRef.current ? `text (${t.tagName})` : `文字 (${t.tagName})`);
    }

    const segEntries = Object.entries(draft.segmentChanges);
    if (segEntries.length > 0) {
      for (const [slotKey, segVal] of segEntries) {
        patches.push({
          id: t.id,
          kind: 'set-text-segment',
          segmentIndex: Number(slotKey),
          value: segVal,
          meta,
        });
      }
      summaryParts.push(isEnRef.current ? `text segments (${t.tagName})` : `文本片段 (${t.tagName})`);
    }

    if (draft.hasPlaceholderChange && (t.tagName === 'input' || t.tagName === 'textarea')) {
      patches.push({
        id: t.id,
        kind: 'set-attributes',
        attributes: { placeholder: draft.placeholderVal },
        meta,
      });
      summaryParts.push(isEnRef.current ? `placeholder (${t.tagName})` : `占位提示 (${t.tagName})`);
    }

    if (draft.hasImageChange && t.kind === 'image') {
      patches.push({ id: t.id, kind: 'set-image', src: draft.srcVal, alt: draft.altVal, meta });
      summaryParts.push(isEnRef.current ? `image (${t.tagName})` : `图片 (${t.tagName})`);
    }

    const rawStyleEntries = Object.entries(draft.styles) as Array<[keyof ManualEditStyles, string | undefined]>;
    if (rawStyleEntries.length > 0) {
      const normalizedStyles: Partial<ManualEditStyles> = {};
      for (const [k, v] of rawStyleEntries) {
        const rawStr = typeof v === 'string' ? v : '';
        normalizedStyles[k] = LENGTH_STYLE_KEYS.has(k) ? normalizeCssLengthValue(rawStr) : rawStr;
        touchedStyleKeysRef.current.add(k);
      }
      const idsToPatch =
        draft.batchTargetIds && draft.batchTargetIds.length > 1 ? draft.batchTargetIds : [t.id];
      for (const batchId of idsToPatch) {
        patches.push({
          id: batchId,
          kind: 'set-style',
          styles: normalizedStyles,
          ...(batchId === t.id ? { meta } : {}),
        });
      }
      summaryParts.push(
        idsToPatch.length > 1
          ? isEnRef.current
            ? `batch styles (${idsToPatch.length} elements)`
            : `批量样式 (${idsToPatch.length} 个元素)`
          : isEnRef.current
            ? `styles (${t.tagName}.${Object.keys(normalizedStyles).slice(0, 2).join('/')})`
            : `样式 (${t.tagName}.${Object.keys(normalizedStyles).slice(0, 2).join('/')})`
      );
    }

    if (patches.length > 0) {
      const summary = isEnRef.current
        ? `Direct edit: ${summaryParts.join(' + ')}`
        : `直改${summaryParts.join(' + ')}`;
      const cbs = callbacksRef.current;
      if (cbs.onApplyPatches) {
        cbs.onApplyPatches(patches, summary, draft.contextKey);
      } else {
        for (const p of patches) {
          cbs.onApplyPatch(p, summary, draft.contextKey);
        }
      }
      setSaveState('saved');
      setModifiedSinceSelect(true);
    } else {
      setSaveState('idle');
    }
  }, []);

  const commitDraftBodyRef = useRef(commitPendingDraftBody);
  commitDraftBodyRef.current = commitPendingDraftBody;

  const rangeWindowCleanupRef = useRef<(() => void) | null>(null);
  const gestureGateRef = useRef<AutoSaveGestureGate | null>(null);
  if (!gestureGateRef.current) {
    gestureGateRef.current = createAutoSaveGestureGate({
      debounceMs: AUTO_SAVE_DEBOUNCE_MS,
      colorIdleMs: 1400,
      onPending: () => setSaveState('saving'),
      onFlush: () => commitDraftBodyRef.current(),
    });
  }

  const flushPendingDraft = useCallback(() => {
    rangeWindowCleanupRef.current?.();
    rangeWindowCleanupRef.current = null;
    gestureGateRef.current?.flush();
  }, []);

  const flushRef = useRef(flushPendingDraft);
  flushRef.current = flushPendingDraft;

  const scheduleAutoSave = useCallback(
    (immediate = false, source: AutoSaveScheduleSource = 'default') => {
      gestureGateRef.current?.schedule(immediate, source);
    },
    []
  );

  const beginRangeSliderGesture = useCallback(() => {
    const gate = gestureGateRef.current;
    if (!gate) return;
    gate.beginRangeGesture();
    if (typeof window === 'undefined' || rangeWindowCleanupRef.current) return;
    const detachListeners = () => {
      window.removeEventListener('pointerup', finishOnWindowRelease, true);
      window.removeEventListener('pointercancel', finishOnWindowRelease, true);
      window.removeEventListener('mouseup', finishOnWindowRelease, true);
      window.removeEventListener('touchend', finishOnWindowRelease, true);
      window.removeEventListener('blur', finishOnWindowRelease);
      rangeWindowCleanupRef.current = null;
    };
    const finishOnWindowRelease = () => {
      detachListeners();
      gate.endRangeGesture();
    };
    rangeWindowCleanupRef.current = detachListeners;
    window.addEventListener('pointerup', finishOnWindowRelease, true);
    window.addEventListener('pointercancel', finishOnWindowRelease, true);
    window.addEventListener('mouseup', finishOnWindowRelease, true);
    window.addEventListener('touchend', finishOnWindowRelease, true);
    window.addEventListener('blur', finishOnWindowRelease);
  }, []);

  const endRangeSliderGesture = useCallback(() => {
    rangeWindowCleanupRef.current?.();
    rangeWindowCleanupRef.current = null;
    gestureGateRef.current?.endRangeGesture();
  }, []);

  const beginColorPickerGesture = useCallback(() => {
    gestureGateRef.current?.beginColorGesture();
  }, []);

  const endColorPickerGesture = useCallback(() => {
    gestureGateRef.current?.endColorGesture();
  }, []);

  useEffect(() => {
    onRegisterFlush?.(() => flushRef.current());
    return () => {
      onRegisterFlush?.(null);
    };
  }, [onRegisterFlush]);

  useEffect(() => {
    return () => {
      rangeWindowCleanupRef.current?.();
      rangeWindowCleanupRef.current = null;
      flushRef.current();
    };
  }, []);

  useEffect(() => {
    const prevId = prevTargetIdRef.current;
    const nextId = target?.id ?? null;
    const prevCtx = prevContextKeyRef.current;
    const didHistoryStep = prevHistoryRevRef.current !== historyRev;
    prevHistoryRevRef.current = historyRev;

    if (prevCtx !== contextKey || prevId !== nextId) {
      // Switching elements, screens, or projects: commit pending draft to its pinned contextKey immediately!
      flushRef.current();
      prevContextKeyRef.current = contextKey;
      prevTargetIdRef.current = nextId;
      touchedStyleKeysRef.current = new Set();
      if (!target) {
        selectionBaselineRef.current = null;
        setSaveState('idle');
        setModifiedSinceSelect(false);
        return;
      }
      const nextBase = buildBaseline(target);
      selectionBaselineRef.current = nextBase;
      setTextVal(nextBase.text);
      setSegmentVals(segmentsToRecord(nextBase.textSegments));
      setHrefVal(nextBase.href);
      setSrcVal(nextBase.src);
      setAltVal(nextBase.alt);
      setPlaceholderVal(nextBase.placeholder);
      setStyles(nextBase.styles);
      setSaveState('idle');
      setModifiedSinceSelect(false);
      return;
    }

    // Same element refreshed from canvas (e.g. Undo/Redo, inline text edit, drag commit, or selection sync)
    if (target && !pendingRef.current && !gestureGateRef.current?.isGestureActive()) {
      const refreshed = buildBaseline(target);
      const base = selectionBaselineRef.current;
      if (base && base.id === refreshed.id) {
        if ((refreshed.styles.transform || '') !== (base.styles.transform || '')) {
          touchedStyleKeysRef.current.add('transform');
          setModifiedSinceSelect(true);
        }
        if ((refreshed.styles.display || '') !== (base.styles.display || '')) {
          touchedStyleKeysRef.current.add('display');
        }
        const refreshedSegMap = segmentsToRecord(refreshed.textSegments);
        const baseSegMap = segmentsToRecord(base.textSegments);
        const segChanged = base.textSegments.some(
          (seg) => (refreshedSegMap[seg.slot] ?? '') !== (baseSegMap[seg.slot] ?? '')
        );
        if (
          segChanged ||
          refreshed.text !== base.text ||
          refreshed.href !== base.href ||
          refreshed.src !== base.src ||
          refreshed.alt !== base.alt ||
          refreshed.placeholder !== base.placeholder
        ) {
          setModifiedSinceSelect(true);
        }
      }
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const typingInPanel = Boolean(
        activeEl &&
          panelRootRef.current?.contains(activeEl) &&
          (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA') &&
          (activeEl as HTMLInputElement).type !== 'range' &&
          (activeEl as HTMLInputElement).type !== 'color'
      );
      if (didHistoryStep || !typingInPanel) {
        setTextVal(refreshed.text);
        if (base && base.id === refreshed.id && base.textSegments.length >= 2) {
          const nextSegMap: Record<number, string> = {};
          const rawMap = segmentsToRecord(refreshed.textSegments);
          for (const bs of base.textSegments) {
            nextSegMap[bs.slot] = rawMap[bs.slot] ?? '';
          }
          for (const rs of refreshed.textSegments) {
            nextSegMap[rs.slot] = rs.text;
          }
          setSegmentVals(nextSegMap);
        } else {
          setSegmentVals(segmentsToRecord(refreshed.textSegments));
        }
        setHrefVal(refreshed.href);
        setSrcVal(refreshed.src);
        setAltVal(refreshed.alt);
        setPlaceholderVal(refreshed.placeholder);
        setStyles(refreshed.styles);
      }
    }
  }, [target, contextKey, historyRev]);

  if (!target) {
    return localizeNode(
      <aside
        data-workspace-drawer="right"
        data-manual-edit-panel="true"
        className="absolute inset-y-2 right-2 z-30 hidden w-[264px] max-w-[calc(100%-16px)] shrink-0 flex-col overflow-y-auto rounded-[8px] border border-black/[0.08] bg-white p-3.5 text-[12px] shadow-[0_14px_36px_rgba(24,23,21,0.14)] xl:static xl:inset-auto xl:z-auto xl:flex xl:shadow-none"
      >
        <div className="flex items-center justify-between border-b border-black/[0.06] pb-2.5">
          <div className="flex items-center gap-1.5">
            <span className="font-medium text-[#181715]">元素属性</span>
            <InfoTip
              size="xs"
              align="end"
              label="元素直改说明"
              content="调整文字、图片、配色、圆角与间距会自动实时写入源码；双击画布文字可原地编辑，支持 ⌘Z / Ctrl+Z 随时撤销。"
            />
          </div>
          <div className="flex items-center gap-1">
            {(onUndo || onRedo) && (
              <>
                <button
                  type="button"
                  disabled={!canUndo}
                  onClick={() => {
                    flushRef.current();
                    onUndo?.();
                  }}
                  title="撤销 (⌘Z / Ctrl+Z)"
                  aria-label="撤销"
                  className="rounded p-1 text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715] disabled:opacity-30"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={!canRedo}
                  onClick={() => {
                    flushRef.current();
                    onRedo?.();
                  }}
                  title="重做 (⌘⇧Z / Ctrl+Y)"
                  aria-label="重做"
                  className="rounded p-1 text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715] disabled:opacity-30"
                >
                  <Redo2 className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            <button onClick={onClose} className="rounded p-0.5 text-[#8a8880] hover:bg-black/[0.04]">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <div className="mt-6 rounded-[8px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-5 text-center">
          <div className="mx-auto mb-2 grid h-7 w-7 place-items-center rounded-[6px] bg-black/[0.05] text-[#181715]">
            <Type className="h-3.5 w-3.5" />
          </div>
          <div className="font-medium text-[#181715]">点选画布元素</div>
        </div>
        {(insertableComponents.length > 0 || onOpenBrandAssetsModal) && (
          <section
            data-manual-edit-components-drawer="true"
            className="mt-4 space-y-2 border-t border-black/[0.06] pt-3"
          >
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium text-[#68665f]">标准组件与品牌资产</span>
              {onOpenResourceDrawer ? (
                <button
                  type="button"
                  onClick={onOpenResourceDrawer}
                  className="inline-flex items-center gap-1 rounded-[5px] border border-black/[0.1] bg-[#faf9f6] px-1.5 py-0.5 text-[10px] font-medium text-[#181715] hover:border-black/[0.25]"
                >
                  <Package className="h-2.5 w-2.5" />
                  <span>资源抽屉 (⌘⇧L)</span>
                </button>
              ) : (
                onOpenBrandAssetsModal && (
                  <button
                    type="button"
                    onClick={onOpenBrandAssetsModal}
                    className="inline-flex items-center gap-1 rounded-[5px] border border-black/[0.1] bg-[#faf9f6] px-1.5 py-0.5 text-[10px] font-medium text-[#181715] hover:border-black/[0.25]"
                  >
                    <Palette className="h-2.5 w-2.5" />
                    <span>资产库 ({brandAssets.length})</span>
                  </button>
                )
              )}
            </div>
            {insertableComponents.length > 0 && (
              <div className="grid grid-cols-1 gap-1.5">
                {insertableComponents.slice(0, 6).map((comp) => {
                  const compTitle = isEn ? comp.enLabel : comp.label;
                  return (
                    <div
                      key={comp.id}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData(
                          'application/x-hidesign-component',
                          JSON.stringify({ html: comp.html, label: compTitle })
                        );
                        e.dataTransfer.effectAllowed = 'copy';
                      }}
                      className="flex cursor-grab items-center justify-between gap-1.5 rounded-[6px] border border-black/[0.08] bg-[#faf9f6] px-2 py-1.5 text-[11px] hover:border-black/[0.22] active:cursor-grabbing"
                    >
                      <span className="truncate text-[#181715]">
                        <RawText>{compTitle}</RawText>
                      </span>
                      <button
                        type="button"
                        data-insert-ds-component={comp.id}
                        onClick={() => {
                          onApplyPatch(
                            {
                              id: '__body__',
                              kind: 'insert-html',
                              position: 'inside',
                              html: comp.html,
                            },
                            isEn
                              ? `Insert component (${comp.enLabel})`
                              : `插入规范组件 (${comp.label})`,
                            contextKey
                          );
                        }}
                        className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-[#181715] px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-[#2e2c29]"
                      >
                        <Plus className="h-2.5 w-2.5" /> 插入
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </aside>
    );
  }

  const ensurePendingForTarget = (): PendingDraft => {
    if (
      pendingRef.current &&
      pendingRef.current.target.id === target.id &&
      pendingRef.current.contextKey === contextKey
    ) {
      pendingRef.current.target = target;
      pendingRef.current.batchTargetIds = effectiveSelectedIds;
      return pendingRef.current;
    }
    const created: PendingDraft = {
      contextKey,
      target,
      batchTargetIds: effectiveSelectedIds,
      styles: {},
      hasTextChange: false,
      textVal,
      segmentChanges: {},
      hasHrefChange: false,
      hrefVal,
      hasImageChange: false,
      srcVal,
      altVal,
      hasPlaceholderChange: false,
      placeholderVal,
    };
    pendingRef.current = created;
    return created;
  };

  const applyStylePatch = (
    patch: Partial<ManualEditStyles>,
    immediate = false,
    source: AutoSaveScheduleSource = 'field'
  ) => {
    const nextStyles = { ...styles, ...patch };
    setStyles(nextStyles);
    setModifiedSinceSelect(true);

    const previewPayload: Partial<ManualEditStyles> = {};
    const pending = ensurePendingForTarget();
    for (const [k, rawV] of Object.entries(patch) as Array<[keyof ManualEditStyles, string | undefined]>) {
      const val = rawV ?? '';
      pending.styles[k] = val;
      touchedStyleKeysRef.current.add(k);
      if (LENGTH_STYLE_KEYS.has(k)) {
        // Avoid sending incomplete trailing-decimal numbers like "1." to live DOM
        if (!/^-?\d+\.$/.test(val.trim())) {
          previewPayload[k] = normalizeCssLengthValue(val);
        }
      } else {
        previewPayload[k] = val;
      }
    }
    if (Object.keys(previewPayload).length > 0) {
      for (const batchId of effectiveSelectedIds) {
        onPreviewStyles(batchId, previewPayload);
      }
    }
    scheduleAutoSave(immediate, source);
  };

  const updateStyle = (
    key: keyof ManualEditStyles,
    value: string,
    immediate = false,
    source: AutoSaveScheduleSource = 'field'
  ) => {
    if (key === 'borderColor') {
      const hasVisibleBorderColor = !isTransparentCssColor(value);
      const curBorderStyle = (styles.borderStyle || target.styles.borderStyle || '').trim().toLowerCase();
      if (hasVisibleBorderColor && (!curBorderStyle || curBorderStyle === 'none')) {
        applyStylePatch(
          {
            borderColor: value,
            borderStyle: 'solid',
            borderTopWidth: styles.borderTopWidth && styles.borderTopWidth !== '0px' ? styles.borderTopWidth : '1px',
            borderRightWidth: styles.borderRightWidth && styles.borderRightWidth !== '0px' ? styles.borderRightWidth : '1px',
            borderBottomWidth: styles.borderBottomWidth && styles.borderBottomWidth !== '0px' ? styles.borderBottomWidth : '1px',
            borderLeftWidth: styles.borderLeftWidth && styles.borderLeftWidth !== '0px' ? styles.borderLeftWidth : '1px',
          },
          immediate,
          source
        );
        return;
      }
    }
    applyStylePatch({ [key]: value }, immediate, source);
  };

  const handleLengthBlur = (key: keyof ManualEditStyles) => {
    const current = styles[key];
    if (typeof current === 'string' && current.trim() !== '') {
      const normalized = normalizeCssLengthValue(current);
      if (normalized !== current) {
        setStyles((prev) => ({ ...prev, [key]: normalized }));
        if (pendingRef.current && pendingRef.current.target.id === target.id) {
          pendingRef.current.styles[key] = normalized;
        }
        for (const batchId of effectiveSelectedIds) {
          onPreviewStyles(batchId, { [key]: normalized });
        }
      }
    }
    flushPendingDraft();
  };

  const handleNumericKeyDown = (
    e: React.KeyboardEvent<HTMLInputElement>,
    key: keyof ManualEditStyles,
    opts?: { defaultUnit?: string; allowNegative?: boolean; step?: number }
  ) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      handleLengthBlur(key);
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const baseStep = opts?.step ?? 1;
      const mult = e.shiftKey ? 10 : 1;
      const delta = (e.key === 'ArrowUp' ? 1 : -1) * baseStep * mult;
      const next = stepCssNumericValue(styles[key] || '', delta, {
        defaultUnit: opts?.defaultUnit ?? 'px',
        allowNegative: opts?.allowNegative ?? false,
      });
      updateStyle(key, next, false);
    }
  };

  const resetToSelectionBaseline = () => {
    gestureGateRef.current?.cancelTimer();
    pendingRef.current = null;

    const base =
      selectionBaselineRef.current?.id === target.id
        ? selectionBaselineRef.current
        : buildBaseline(target);
    const meta = buildPatchMeta(target, base);

    const patches: ManualEditPatch[] = [];
    const restoredStyles: Partial<ManualEditStyles> = {};
    for (const key of touchedStyleKeysRef.current) {
      restoredStyles[key] = base.inlineStyles[key] ?? '';
    }
    if (Object.keys(restoredStyles).length > 0) {
      onPreviewStyles(target.id, restoredStyles);
      patches.push({ id: target.id, kind: 'set-style', styles: restoredStyles, meta });
    }

    if (base.kind === 'link') {
      if (base.canEditText && (textVal !== base.text || hrefVal !== base.href)) {
        onPreviewText(target.id, base.text);
        onPreviewAttributes?.(target.id, { href: base.href });
        patches.push({ id: target.id, kind: 'set-link', text: base.text, href: base.href, meta });
      } else if (hrefVal !== base.href) {
        onPreviewAttributes?.(target.id, { href: base.href });
        patches.push({ id: target.id, kind: 'set-attributes', attributes: { href: base.href }, meta });
      }
    } else if (base.canEditText && textVal !== base.text) {
      onPreviewText(target.id, base.text);
      patches.push({ id: target.id, kind: 'set-text', value: base.text, meta });
    }

    if (base.textSegments.length >= 2) {
      for (const baseSeg of base.textSegments) {
        if ((segmentVals[baseSeg.slot] ?? '') !== baseSeg.text) {
          onPreviewTextSegment?.(target.id, baseSeg.slot, baseSeg.text);
          patches.push({
            id: target.id,
            kind: 'set-text-segment',
            segmentIndex: baseSeg.slot,
            value: baseSeg.text,
            meta,
          });
        }
      }
    }

    if ((target.tagName === 'input' || target.tagName === 'textarea') && placeholderVal !== base.placeholder) {
      onPreviewAttributes?.(target.id, { placeholder: base.placeholder });
      patches.push({
        id: target.id,
        kind: 'set-attributes',
        attributes: { placeholder: base.placeholder },
        meta,
      });
    }

    if (base.kind === 'image' && (srcVal !== base.src || altVal !== base.alt)) {
      onPreviewImage?.(target.id, base.src, base.alt);
      patches.push({ id: target.id, kind: 'set-image', src: base.src, alt: base.alt, meta });
    }

    setStyles(base.styles);
    setTextVal(base.text);
    setSegmentVals(segmentsToRecord(base.textSegments));
    setHrefVal(base.href);
    setSrcVal(base.src);
    setAltVal(base.alt);
    setPlaceholderVal(base.placeholder);
    touchedStyleKeysRef.current = new Set();
    setModifiedSinceSelect(false);

    if (patches.length > 0) {
      const summary = isEn ? `Reset element (<${target.tagName}>)` : `重置元素 (<${target.tagName}>)`;
      if (onApplyPatches) {
        onApplyPatches(patches, summary, contextKey);
      } else {
        for (const p of patches) {
          onApplyPatch(p, summary, contextKey);
        }
      }
      setSaveState('saved');
    } else {
      setSaveState('idle');
    }
  };

  const baselineIsSegments =
    selectionBaselineRef.current?.id === target.id &&
    selectionBaselineRef.current.textSegments.length >= 2 &&
    !selectionBaselineRef.current.canEditText;
  const baselineSegments = baselineIsSegments
    ? selectionBaselineRef.current!.textSegments
    : target.fields?.textSegments && target.fields.textSegments.length >= 2
      ? target.fields.textSegments
      : [];
  const allowTextEditing = !baselineIsSegments && canEditTargetText(target);
  const hasTextSegments = !allowTextEditing && baselineSegments.length >= 2;
  const opacityNumeric = parseOpacityValue(styles.opacity);
  const ancestors: ManualEditHierarchyItem[] = target.ancestors || [];
  const childItems: ManualEditHierarchyItem[] = target.children || [];
  const immediateParent = ancestors.length > 0 ? ancestors[ancestors.length - 1] : null;
  const visibleBreadcrumbs = ancestors.slice(-3);
  const canResetElement = modifiedSinceSelect || Boolean(pendingRef.current);

  const selectHierarchyItem = (id: string) => {
    flushPendingDraft();
    onHoverTargetById?.(null);
    onSelectTargetById?.(id);
  };

  return localizeNode(
    <>
      {collapsedOnCompact && (
        <button
          type="button"
          data-expand-manual-panel="true"
          onClick={() => setCollapsedOnCompact(false)}
          title="展开属性面板"
          aria-label="展开属性面板"
          className={`absolute top-2 right-2 z-30 inline-flex items-center gap-1.5 rounded-full border border-black/[0.12] bg-white/95 px-2.5 py-1 text-[11px] font-medium text-[#181715] shadow-[0_6px_18px_rgba(24,23,21,0.14)] backdrop-blur transition hover:border-black/[0.25] max-sm:top-auto max-sm:right-3 max-sm:bottom-3 ${
            bottomSplitBelowLg ? 'md:max-lg:top-auto md:max-lg:right-3 md:max-lg:bottom-3 ' : ''
          }xl:hidden`}
        >
          <span className="rounded bg-[#181715] px-1.5 py-0.5 font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-white">
            {target.tagName}
          </span>
          <span>展开属性</span>
        </button>
      )}
      <aside
        ref={panelRootRef}
        onPointerDownCapture={(e) => {
          if (!gestureGateRef.current?.isColorGestureActive()) return;
          const el = e.target as HTMLInputElement | null;
          if (el && el.tagName === 'INPUT' && el.type === 'color') return;
          gestureGateRef.current.endColorGesture();
        }}
        data-workspace-drawer="right"
        data-manual-edit-panel="true"
        className={`od-landscape-side-inspector thin-scroll absolute inset-y-2 right-2 z-30 min-h-0 w-[268px] max-w-[calc(100%-16px)] shrink-0 flex-col overflow-hidden rounded-[8px] border border-black/[0.08] bg-white text-[12px] shadow-[0_14px_36px_rgba(24,23,21,0.14)] max-sm:static max-sm:inset-auto max-sm:z-auto max-sm:h-[44%] max-sm:max-h-[44%] max-sm:min-h-0 max-sm:w-full max-sm:max-w-none max-sm:shadow-none ${
          bottomSplitBelowLg
            ? 'md:max-lg:static md:max-lg:inset-auto md:max-lg:z-auto md:max-lg:h-[40%] md:max-lg:max-h-[40%] md:max-lg:min-h-0 md:max-lg:w-full md:max-lg:max-w-none md:max-lg:shadow-none '
            : ''
        }${
          openingOverlayPassThrough
            ? bottomSplitBelowLg
              ? 'sm:max-md:pointer-events-none lg:max-xl:pointer-events-none '
              : 'sm:max-xl:pointer-events-none '
            : ''
        }xl:static xl:inset-auto xl:z-auto xl:flex xl:shadow-none ${
          collapsedOnCompact ? 'hidden' : 'flex'
        }`}
      >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-black/[0.06] bg-white px-3 py-2.5 max-sm:py-1.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-[#181715] px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.06em] text-white">
              {target.tagName}
            </span>
            <span className="truncate font-medium text-[#181715]"><RawText>{target.label}</RawText></span>
            <InfoTip
              size="xs"
              align="end"
              label="元素直改说明"
              content="修改会自动写入源码；点击层级或内部元素可逐层深入调整，支持 ⌘Z / Ctrl+Z 撤销。"
            />
          </div>
          <div className="mt-0.5 truncate font-mono text-[10px] text-[#8a8880]">
            #{target.id} · {Math.round(target.rect.width)}×{Math.round(target.rect.height)}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-collapse-manual-panel="true"
            onClick={() => {
              flushPendingDraft();
              setCollapsedOnCompact(true);
            }}
            className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04] hover:text-[#181715] xl:hidden"
            title="收起属性面板"
            aria-label="收起属性面板"
          >
            <ChevronRight className={`h-3.5 w-3.5 max-sm:rotate-90${bottomSplitBelowLg ? ' md:max-lg:rotate-90' : ''}`} />
          </button>
          <button
            onClick={() => {
              flushPendingDraft();
              onClose();
            }}
            className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04] hover:text-[#181715]"
            title="关闭属性面板"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Hierarchy Breadcrumb Bar (Jump to outer parent wrappers in 1 click) */}
      {onSelectTargetById && visibleBreadcrumbs.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-1 border-b border-black/[0.06] bg-[#fafaf8] px-3 py-1.5 text-[10.5px]">
          <div className="flex min-w-0 flex-wrap items-center gap-0.5 text-[#68665f]">
            {ancestors.length > visibleBreadcrumbs.length && (
              <span className="px-0.5 text-[#a2a19b]">…</span>
            )}
            {visibleBreadcrumbs.map((anc) => (
              <React.Fragment key={anc.id}>
                <button
                  type="button"
                  onClick={() => selectHierarchyItem(anc.id)}
                  onMouseEnter={() => onHoverTargetById?.(anc.id)}
                  onMouseLeave={() => onHoverTargetById?.(null)}
                  title={`选中外层 <${anc.tagName}> (${anc.label})`}
                  className="max-w-[76px] truncate rounded px-1 py-0.5 font-mono text-[10px] text-[#57554e] transition hover:bg-black/[0.06] hover:text-[#181715]"
                >
                  {anc.tagName}
                </button>
                <ChevronRight className="h-2.5 w-2.5 shrink-0 text-[#b5b4ae]" />
              </React.Fragment>
            ))}
            <span className="rounded bg-black/[0.06] px-1 py-0.5 font-mono text-[10px] font-medium text-[#181715]">
              {target.tagName}
            </span>
          </div>
          {immediateParent && (
            <button
              type="button"
              onClick={() => selectHierarchyItem(immediateParent.id)}
              onMouseEnter={() => onHoverTargetById?.(immediateParent.id)}
              onMouseLeave={() => onHoverTargetById?.(null)}
              title={`选中父级元素 <${immediateParent.tagName}> (Shift+Enter)`}
              className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-[#57554e] transition hover:bg-black/[0.06] hover:text-[#181715]"
            >
              <ArrowUpLeft className="h-2.5 w-2.5" />
              <span>父级</span>
            </button>
          )}
        </div>
      )}

      {/* Multi-Select Batch Edit Banner */}
      {isMultiSelect && (
        <div
          data-manual-edit-multiselect="true"
          className="flex items-center justify-between border-b border-black/[0.06] bg-amber-50/85 px-3 py-1.5 text-[11px] text-amber-950"
        >
          <span className="font-medium">
            {isEn
              ? `${effectiveSelectedIds.length} elements selected · Batch style edit`
              : `已多选 ${effectiveSelectedIds.length} 个元素 · 批量改样式`}
          </span>
          <span className="text-[10px] text-amber-800">Shift+Click</span>
        </div>
      )}

      {/* Quick Actions */}
      <div className="space-y-1.5 border-b border-black/[0.06] bg-[#faf9f6] px-3 py-2 max-sm:py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onQuoteToChat(target)}
            className="inline-flex h-7 shrink-0 grow items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] border border-black/[0.1] bg-white px-2.5 text-[11px] font-medium text-[#181715] transition hover:border-black/[0.25]"
          >
            <MessageSquareQuote className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
            <span>引用到对话</span>
          </button>
          <button
            type="button"
            data-manual-edit-duplicate="true"
            disabled={target.id.startsWith('od-dyn:')}
            onClick={() => {
              flushPendingDraft();
              onApplyPatch(
                { id: target.id, kind: 'duplicate-element' },
                isEn ? `Duplicate <${target.tagName}>` : `克隆元素 <${target.tagName}>`,
                contextKey
              );
            }}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2 text-[11px] text-[#3d3c37] transition hover:border-black/[0.25] hover:text-[#181715] disabled:opacity-35"
            title="克隆当前节点 (⌘D / Ctrl+D)"
          >
            <Copy className="h-3 w-3" />
            <span>克隆</span>
          </button>
          <button
            type="button"
            data-manual-edit-copy-figma-svg="true"
            onClick={() => {
              const rawBgToken = (figmaTokenValues['--bg'] || '').trim();
              const bgHexM = /^#([0-9a-f]{3}|[0-9a-f]{6})\b/i.exec(rawBgToken);
              let preferDarkVariant = false;
              if (bgHexM) {
                const h =
                  bgHexM[1]!.length === 3
                    ? bgHexM[1]!
                        .split('')
                        .map((c) => c + c)
                        .join('')
                    : bgHexM[1]!;
                const r = parseInt(h.slice(0, 2), 16);
                const g = parseInt(h.slice(2, 4), 16);
                const b = parseInt(h.slice(4, 6), 16);
                preferDarkVariant = 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
              }
              const liveLookup = buildFigmaResourceVectorLookup(workspaceResources, {
                preferDarkVariant,
              });
              const svgMarkup = buildFigmaPasteableSvgFromTarget(
                target,
                styles,
                figmaTokenValues,
                liveLookup
              );
              void copyTextToClipboard(svgMarkup);
              setCopiedFigmaSvg(true);
              setTimeout(() => setCopiedFigmaSvg(false), 1600);
              onNotify?.('已复制为 Figma 可粘贴内联样式 SVG');
            }}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2 text-[11px] text-[#3d3c37] transition hover:border-black/[0.25] hover:text-[#181715]"
            title="复制选中节点为可直接在 Figma 中 ⌘V 粘贴的内联样式矢量 SVG"
          >
            {copiedFigmaSvg ? (
              <Check className="h-3 w-3 text-emerald-700" />
            ) : (
              <Figma className="h-3 w-3" />
            )}
            <span>{copiedFigmaSvg ? '已复制' : 'SVG'}</span>
          </button>
          {onSaveElementToResourceLibrary && (
            <button
              type="button"
              data-manual-edit-save-to-resources="true"
              disabled={savingToLibrary || !target.outerHtml}
              onClick={() => {
                flushPendingDraft();
                const isSvgNode = target.tagName.toLowerCase() === 'svg';
                const kind: 'vector' | 'component' = isSvgNode ? 'vector' : 'component';
                const cleanOuterHtml = dehydrateSandboxRuntimeDomHtml(target.outerHtml);
                const tokenized = tokenizeHtmlColorsAgainstTokensCss(
                  cleanOuterHtml,
                  tokensCss || ''
                );
                const inferredName =
                  (target.text || target.fields?.alt || target.label || target.tagName)
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 36) || (isSvgNode ? '沉淀矢量图标' : '沉淀交互组件');
                setSavingToLibrary(true);
                void onSaveElementToResourceLibrary({
                  kind,
                  name: inferredName,
                  textContent: tokenized.tokenizedHtml || cleanOuterHtml,
                })
                  .then(() => {
                    onNotify?.(
                      tokenized.replacedCount > 0
                        ? isEn
                          ? `Saved to Resource Library (${tokenized.replacedCount} colors tokenized)`
                          : `已存入空间资源库（自动变量化 ${tokenized.replacedCount} 处色值）`
                        : isEn
                          ? 'Saved to Workspace Resource Library'
                          : '已存入空间资源库'
                    );
                  })
                  .catch((err) => {
                    onNotify?.(err instanceof Error ? err.message : '存入空间资源库失败');
                  })
                  .finally(() => {
                    setSavingToLibrary(false);
                  });
              }}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2 text-[11px] text-[#3d3c37] transition hover:border-black/[0.25] hover:text-[#181715] disabled:opacity-40"
              title="将当前节点自动抽离色值变量并存入空间设计资源库"
            >
              <Package className="h-3 w-3" />
              <span>{savingToLibrary ? '入库中' : '入库'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              gestureGateRef.current?.cancelTimer();
              pendingRef.current = null;
              const base =
                selectionBaselineRef.current?.id === target.id ? selectionBaselineRef.current : null;
              onApplyPatch(
                { id: target.id, kind: 'remove-element', meta: buildPatchMeta(target, base) },
                isEn ? `Remove element <${target.tagName}>` : `移除元素 <${target.tagName}>`,
                contextKey
              );
            }}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-[6px] border border-black/[0.09] bg-white text-[#8a8880] transition hover:border-red-300 hover:bg-red-50 hover:text-red-600"
            title="删除元素 (Delete)"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Flex/Grid Flow Sibling Reorder & Reset Translate Strip */}
        {((target.siblingCount ?? 1) > 1 ||
          Boolean(styles.transform && styles.transform !== 'none') ||
          onToggleFlowReorderMode) && (
          <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5 text-[10.5px]">
            <div className="flex items-center gap-1">
              {(target.siblingCount ?? 1) > 1 && !target.id.startsWith('od-dyn:') && (
                <>
                  <button
                    type="button"
                    data-manual-edit-reorder="prev"
                    disabled={(target.siblingIndex ?? 0) <= 0}
                    onClick={() => {
                      flushPendingDraft();
                      onApplyPatch(
                        { id: target.id, kind: 'reorder-sibling', direction: 'prev' },
                        isEn ? `Move <${target.tagName}> earlier` : `同级前移 <${target.tagName}>`,
                        contextKey
                      );
                    }}
                    className="inline-flex items-center gap-0.5 rounded-[5px] border border-black/[0.1] bg-white px-1.5 py-0.5 text-[#3d3c37] hover:border-black/[0.25] disabled:opacity-35"
                    title="在文档流（Flex / Grid）中向前移动同级顺序"
                  >
                    <ArrowUp className="h-2.5 w-2.5" /> 前移
                  </button>
                  <button
                    type="button"
                    data-manual-edit-reorder="next"
                    disabled={(target.siblingIndex ?? 0) >= (target.siblingCount ?? 1) - 1}
                    onClick={() => {
                      flushPendingDraft();
                      onApplyPatch(
                        { id: target.id, kind: 'reorder-sibling', direction: 'next' },
                        isEn ? `Move <${target.tagName}> later` : `同级后移 <${target.tagName}>`,
                        contextKey
                      );
                    }}
                    className="inline-flex items-center gap-0.5 rounded-[5px] border border-black/[0.1] bg-white px-1.5 py-0.5 text-[#3d3c37] hover:border-black/[0.25] disabled:opacity-35"
                    title="在文档流（Flex / Grid）中向后移动同级顺序"
                  >
                    <ArrowDown className="h-2.5 w-2.5" /> 后移
                  </button>
                </>
              )}
              {onToggleFlowReorderMode && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={flowReorderMode}
                  onClick={() => onToggleFlowReorderMode(!flowReorderMode)}
                  className={`inline-flex items-center gap-1 rounded-[5px] border px-1.5 py-0.5 transition ${
                    flowReorderMode
                      ? 'border-[#181715] bg-[#181715] font-medium text-white'
                      : 'border-black/[0.1] bg-white text-[#57554e] hover:border-black/[0.25]'
                  }`}
                  title="开启后在画布拖拽元素将直接交换 Flex/Grid 同级 DOM 顺序（也可按住 Alt/Option 拖拽）"
                >
                  <MoveVertical className="h-2.5 w-2.5" />
                  <span>流式拖拽</span>
                </button>
              )}
            </div>
            {Boolean(styles.transform && styles.transform !== 'none') && (
              <button
                type="button"
                onClick={() => {
                  const baseDisplay = selectionBaselineRef.current?.inlineStyles.display ?? '';
                  applyStylePatch(
                    {
                      transform: '',
                      ...(styles.display === 'inline-block' && baseDisplay !== 'inline-block'
                        ? { display: baseDisplay }
                        : {}),
                    },
                    true
                  );
                }}
                className="shrink-0 whitespace-nowrap rounded-[5px] border border-black/[0.1] bg-white px-1.5 py-0.5 text-[#57554e] hover:border-black/[0.25] hover:text-[#181715]"
                title="清除画布拖拽偏移 (transform)"
              >
                归零位移
              </button>
            )}
          </div>
        )}
      </div>

      {/* Property Controls */}
      <div className="thin-scroll min-h-0 flex-1 space-y-4 overflow-y-auto p-3 max-sm:space-y-3 max-sm:p-2.5">
        {/* Inner Child Elements Drill-Down (Solves editing elements inside outer containers!) */}
        {onSelectTargetById && childItems.length > 0 && (
          <section className="space-y-1.5 rounded-[7px] border border-black/[0.07] bg-[#faf9f6] p-2">
            <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-[#57554e]">
              <span className="inline-flex min-w-0 items-center gap-1 whitespace-nowrap">
                <Layers className="h-3 w-3 shrink-0 text-[#68665f]" />
                <span className="truncate">内部元素 ({childItems.length})</span>
              </span>
              <span className="shrink-0 whitespace-nowrap text-[10px] font-normal text-[#8a8880]">点击进入编辑</span>
            </div>
            <div className="thin-scroll -mx-1 max-h-36 space-y-1 overflow-y-auto p-1">
              {childItems.map((child) => (
                <button
                  key={child.id}
                  type="button"
                  onClick={() => selectHierarchyItem(child.id)}
                  onMouseEnter={() => onHoverTargetById?.(child.id)}
                  onMouseLeave={() => onHoverTargetById?.(null)}
                  className="flex w-full items-center justify-between gap-1.5 rounded-[5px] border border-black/[0.07] bg-white px-2 py-1 text-left text-[11px] text-[#181715] transition hover:border-[#181715]/40 hover:bg-[#f4f3ef]"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 rounded bg-black/[0.06] px-1 py-0.5 font-mono text-[9.5px] uppercase text-[#57554e]">
                      {child.tagName}
                    </span>
                    <span className="truncate text-[11px] text-[#181715]"><RawText>{child.label}</RawText></span>
                  </div>
                  <ChevronRight className="h-3 w-3 shrink-0 text-[#8a8880]" />
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Content / Text / Mixed Inline Segments / Link */}
        {(allowTextEditing || hasTextSegments || target.kind === 'link') && (
          <section className="space-y-2">
            <div className="text-[11px] font-medium text-[#68665f]">
              {allowTextEditing ? '内容文本' : hasTextSegments ? '文本片段' : '链接地址'}
            </div>
            {allowTextEditing && (
              <textarea
                rows={2}
                value={textVal}
                onChange={(e) => {
                  const nextText = e.target.value;
                  setTextVal(nextText);
                  setModifiedSinceSelect(true);
                  const pending = ensurePendingForTarget();
                  pending.hasTextChange = true;
                  pending.textVal = nextText;
                  onPreviewText(target.id, nextText);
                  scheduleAutoSave(false, 'field');
                }}
                onBlur={flushPendingDraft}
                className="w-full resize-none rounded-[6px] border border-black/[0.11] bg-white px-2.5 py-1.5 text-[12px] text-[#181715] outline-none focus:border-[#181715]"
              />
            )}
            {hasTextSegments && (
              <div className="space-y-1.5">
                {baselineSegments.map((seg, idx) => (
                  <div key={seg.slot} className="flex items-center gap-1.5">
                    <span className="shrink-0 font-mono text-[10px] text-[#8a8880]">
                      #{idx + 1}
                    </span>
                    <input
                      data-manual-edit-segment-slot={seg.slot}
                      value={segmentVals[seg.slot] ?? ''}
                      onChange={(e) => {
                        const nextSeg = e.target.value;
                        setSegmentVals((prev) => ({ ...prev, [seg.slot]: nextSeg }));
                        setModifiedSinceSelect(true);
                        const pending = ensurePendingForTarget();
                        pending.segmentChanges[seg.slot] = nextSeg;
                        onPreviewTextSegment?.(target.id, seg.slot, nextSeg);
                        scheduleAutoSave(false, 'field');
                      }}
                      onBlur={flushPendingDraft}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          flushPendingDraft();
                        }
                      }}
                      className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 text-[12px] text-[#181715] outline-none focus:border-[#181715]"
                    />
                  </div>
                ))}
              </div>
            )}
            {target.kind === 'link' && (
              <div className="flex items-center gap-1.5">
                <Link2 className="h-3.5 w-3.5 shrink-0 text-[#68665f]" />
                <input
                  value={hrefVal}
                  onChange={(e) => {
                    const nextHref = e.target.value;
                    setHrefVal(nextHref);
                    setModifiedSinceSelect(true);
                    const pending = ensurePendingForTarget();
                    pending.hasHrefChange = true;
                    pending.hrefVal = nextHref;
                    onPreviewAttributes?.(target.id, { href: nextHref });
                    scheduleAutoSave(false, 'field');
                  }}
                  onBlur={flushPendingDraft}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      flushPendingDraft();
                    }
                  }}
                  placeholder="https://... 或 detail.html"
                  className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-[#181715]"
                />
              </div>
            )}
          </section>
        )}

        {/* Input / Textarea Placeholder */}
        {(target.tagName === 'input' || target.tagName === 'textarea') && (
          <section className="space-y-2">
            <div className="text-[11px] font-medium text-[#68665f]">
              占位提示 (placeholder)
            </div>
            <input
              value={placeholderVal}
              onChange={(e) => {
                const nextPh = e.target.value;
                setPlaceholderVal(nextPh);
                setModifiedSinceSelect(true);
                const pending = ensurePendingForTarget();
                pending.hasPlaceholderChange = true;
                pending.placeholderVal = nextPh;
                onPreviewAttributes?.(target.id, { placeholder: nextPh });
                scheduleAutoSave(false, 'field');
              }}
              onBlur={flushPendingDraft}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  flushPendingDraft();
                }
              }}
              placeholder="输入占位提示文案..."
              className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2.5 py-1.5 text-[12px] text-[#181715] outline-none focus:border-[#181715]"
            />
          </section>
        )}

        {/* Image Attributes */}
        {target.kind === 'image' && (
          <section className="space-y-2">
            <div className="flex items-center gap-1 text-[11px] font-medium text-[#68665f]">
              <ImageIcon className="h-3 w-3" /> 图片源与替代文本
            </div>
            <input
              value={srcVal}
              onChange={(e) => {
                const nextSrc = e.target.value;
                setSrcVal(nextSrc);
                setModifiedSinceSelect(true);
                const pending = ensurePendingForTarget();
                pending.hasImageChange = true;
                pending.srcVal = nextSrc;
                pending.altVal = altVal;
                onPreviewImage?.(target.id, nextSrc, altVal);
                scheduleAutoSave(false, 'field');
              }}
              onBlur={flushPendingDraft}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  flushPendingDraft();
                }
              }}
              placeholder="图片 URL 或 data:image..."
              className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-[#181715]"
            />
            <input
              value={altVal}
              onChange={(e) => {
                const nextAlt = e.target.value;
                setAltVal(nextAlt);
                setModifiedSinceSelect(true);
                const pending = ensurePendingForTarget();
                pending.hasImageChange = true;
                pending.srcVal = srcVal;
                pending.altVal = nextAlt;
                onPreviewImage?.(target.id, srcVal, nextAlt);
                scheduleAutoSave(false, 'field');
              }}
              onBlur={flushPendingDraft}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  flushPendingDraft();
                }
              }}
              placeholder="图片说明 (alt)"
              className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 text-[11px] outline-none focus:border-[#181715]"
            />
          </section>
        )}

        {/* Typography */}
        <section className="space-y-2 border-t border-black/[0.06] pt-3">
          <div className="text-[11px] font-medium text-[#68665f]">
            排版
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">字号</span>
              <input
                value={styles.fontSize || ''}
                onChange={(e) => updateStyle('fontSize', e.target.value, false)}
                onBlur={() => handleLengthBlur('fontSize')}
                onKeyDown={(e) => handleNumericKeyDown(e, 'fontSize', { defaultUnit: 'px' })}
                placeholder="16px"
                className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-[#181715]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">字重</span>
              <StudioSelect
                size="sm"
                value={styles.fontWeight || '400'}
                onChange={(e) => updateStyle('fontWeight', e.target.value, true)}
                className="rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 text-[11px] transition focus-within:border-[#181715]"
              >
                <option value="400">常规 400</option>
                <option value="500">中等 500</option>
                <option value="600">半粗 600</option>
                <option value="700">粗体 700</option>
              </StudioSelect>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">行高</span>
              <input
                value={styles.lineHeight || ''}
                onChange={(e) => updateStyle('lineHeight', e.target.value, false)}
                onBlur={flushPendingDraft}
                onKeyDown={(e) =>
                  handleNumericKeyDown(e, 'lineHeight', { defaultUnit: '', step: 0.1 })
                }
                placeholder="1.5"
                className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-[#181715]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">对齐</span>
              <div className="grid grid-cols-3 gap-0.5 rounded-[6px] border border-black/[0.11] bg-white p-[2px]">
                {(
                  [
                    { id: 'left', icon: <AlignLeft className="h-3 w-3" /> },
                    { id: 'center', icon: <AlignCenter className="h-3 w-3" /> },
                    { id: 'right', icon: <AlignRight className="h-3 w-3" /> },
                  ] as const
                ).map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => updateStyle('textAlign', a.id, true)}
                    className={`grid place-items-center rounded-[3px] py-1 ${
                      styles.textAlign === a.id
                        ? 'bg-[#181715] text-white'
                        : 'text-[#68665f] hover:bg-[#f4f3ef]'
                    }`}
                  >
                    {a.icon}
                  </button>
                ))}
              </div>
            </label>
          </div>

          <div className="space-y-1">
            <span className="text-[11px] text-[#68665f]">设计规范与品牌字体</span>
            <div className="flex flex-wrap gap-1">
              {semanticTokens.fonts.slice(0, 3).map((ft) => {
                const active = (styles.fontFamily || '').trim() === ft.varExpr;
                return (
                  <button
                    key={ft.cssVar}
                    type="button"
                    data-token-font={ft.cssVar}
                    onClick={() => updateStyle('fontFamily', active ? '' : ft.varExpr, true)}
                    title={`${ft.varExpr} (${ft.rawValue})`}
                    className={`rounded-[5px] border px-1.5 py-0.5 font-mono text-[10px] transition ${
                      active
                        ? 'border-[#181715] bg-[#181715] text-white'
                        : 'border-black/[0.1] bg-[#faf9f6] text-[#57554e] hover:border-black/[0.25]'
                    }`}
                  >
                    <RawText>{ft.cssVar}</RawText>
                  </button>
                );
              })}
              {brandAssets
                .filter((a) => a.kind === 'font')
                .slice(0, 4)
                .map((fa) => {
                  const familyExpr = `"${fa.fontFamily || fa.name}", sans-serif`;
                  const active = (styles.fontFamily || '').includes(fa.fontFamily || fa.name);
                  return (
                    <button
                      key={fa.id}
                      type="button"
                      onClick={() => updateStyle('fontFamily', active ? '' : familyExpr, true)}
                      className={`rounded-[5px] border px-1.5 py-0.5 text-[10px] transition ${
                        active
                          ? 'border-[#181715] bg-[#181715] text-white'
                          : 'border-black/[0.1] bg-white text-[#181715] hover:border-black/[0.25]'
                      }`}
                    >
                      <RawText>{fa.fontFamily || fa.name}</RawText>
                    </button>
                  );
                })}
              {(
                [
                  {
                    id: 'xiaowei',
                    label: '小薇艺术',
                    key: 'ZCOOL XiaoWei',
                    expr: 'Fraunces, "ZCOOL XiaoWei", "Noto Serif SC", "Songti SC", serif',
                  },
                  {
                    id: 'mashanzheng',
                    label: '毛笔招牌',
                    key: 'Ma Shan Zheng',
                    expr: '"Ma Shan Zheng", "Kaiti SC", STKaiti, KaiTi, cursive',
                  },
                  {
                    id: 'kuaile',
                    label: '圆润快乐',
                    key: 'ZCOOL KuaiLe',
                    expr: 'Nunito, "ZCOOL KuaiLe", "PingFang SC", sans-serif',
                  },
                  {
                    id: 'wenkai',
                    label: '霞鹜文楷',
                    key: 'LXGW WenKai TC',
                    expr: '"LXGW WenKai TC", "Kaiti SC", STKaiti, KaiTi, serif',
                  },
                  {
                    id: 'editorial-serif',
                    label: '思源宋体',
                    key: 'Noto Serif SC',
                    expr: '"Source Serif 4", Georgia, "Noto Serif SC", "Songti SC", serif',
                  },
                ] as const
              ).map((wf) => {
                const active = (styles.fontFamily || '').includes(wf.key);
                return (
                  <button
                    key={wf.id}
                    type="button"
                    data-preset-webfont={wf.id}
                    onClick={() => updateStyle('fontFamily', active ? '' : wf.expr, true)}
                    title={wf.expr}
                    className={`rounded-[5px] border px-1.5 py-0.5 text-[10px] transition ${
                      active
                        ? 'border-[#181715] bg-[#181715] text-white'
                        : 'border-black/[0.1] bg-white text-[#57554e] hover:border-black/[0.25]'
                    }`}
                  >
                    {wf.label}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="block space-y-1">
            <span className="text-[11px] text-[#68665f]">文字颜色</span>
            <div className="flex items-center gap-1.5 rounded-[6px] border border-black/[0.11] bg-white px-1.5 py-1">
              <ColorSwatchInput
                value={resolveSwatchHex(styles.color, '#202020')}
                onBeginGesture={beginColorPickerGesture}
                onScrubColor={(hex) => updateStyle('color', hex, false, 'color')}
                onEndGesture={endColorPickerGesture}
              />
              <input
                value={styles.color || ''}
                onChange={(e) => updateStyle('color', e.target.value, false)}
                onBlur={flushPendingDraft}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    flushPendingDraft();
                  }
                }}
                className="w-full bg-transparent font-mono text-[10.5px] outline-none"
              />
            </div>
            {semanticTokens.colors.length > 0 && (
              <div
                data-token-swatch-group="color"
                className="flex flex-wrap items-center gap-1 pt-0.5"
              >
                {semanticTokens.colors.slice(0, 8).map((tk) => {
                  const isBound = (styles.color || '').trim() === tk.varExpr;
                  return (
                    <button
                      key={`fg-${tk.cssVar}`}
                      type="button"
                      data-token-swatch={tk.varExpr}
                      onClick={() => updateStyle('color', tk.varExpr, true)}
                      title={`${tk.varExpr} (${tk.resolvedHex})`}
                      className={`inline-flex items-center gap-1 rounded-[4px] border px-1 py-0.5 font-mono text-[9.5px] transition ${
                        isBound
                          ? 'border-[#181715] bg-[#181715] text-white'
                          : 'border-black/[0.09] bg-[#faf9f6] text-[#57554e] hover:border-black/[0.25]'
                      }`}
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
                        style={{ backgroundColor: tk.resolvedHex }}
                      />
                      <RawText>{tk.cssVar.replace(/^--/, '')}</RawText>
                    </button>
                  );
                })}
              </div>
            )}
          </label>
        </section>

        {/* Fill, Border & Radius */}
        <section className="space-y-2 border-t border-black/[0.06] pt-3">
          <div className="text-[11px] font-medium text-[#68665f]">
            背景 · 边框 · 圆角
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">背景色</span>
              <div className="flex items-center gap-1.5 rounded-[6px] border border-black/[0.11] bg-white px-1.5 py-1">
                <ColorSwatchInput
                  value={resolveSwatchHex(styles.backgroundColor, '#ffffff')}
                  onBeginGesture={beginColorPickerGesture}
                  onScrubColor={(hex) => updateStyle('backgroundColor', hex, false, 'color')}
                  onEndGesture={endColorPickerGesture}
                />
                <input
                  value={styles.backgroundColor || ''}
                  onChange={(e) => updateStyle('backgroundColor', e.target.value, false)}
                  onBlur={flushPendingDraft}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      flushPendingDraft();
                    }
                  }}
                  placeholder="transparent"
                  className="w-full bg-transparent font-mono text-[10.5px] outline-none"
                />
              </div>
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">圆角</span>
              <input
                value={styles.borderRadius || ''}
                onChange={(e) => updateStyle('borderRadius', e.target.value, false)}
                onBlur={() => handleLengthBlur('borderRadius')}
                onKeyDown={(e) => handleNumericKeyDown(e, 'borderRadius', { defaultUnit: 'px' })}
                placeholder="8px"
                className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-[#181715]"
              />
            </label>
          </div>

          {semanticTokens.colors.length > 0 && (
            <div
              data-token-swatch-group="backgroundColor"
              className="flex flex-wrap items-center gap-1"
            >
              {semanticTokens.colors
                .filter((tk) => tk.category === 'background' || tk.category === 'accent' || tk.category === 'other')
                .slice(0, 7)
                .map((tk) => {
                  const isBound = (styles.backgroundColor || '').trim() === tk.varExpr;
                  return (
                    <button
                      key={`bg-${tk.cssVar}`}
                      type="button"
                      data-token-bg-swatch={tk.varExpr}
                      onClick={() => updateStyle('backgroundColor', tk.varExpr, true)}
                      title={`${tk.varExpr} (${tk.resolvedHex})`}
                      className={`inline-flex items-center gap-1 rounded-[4px] border px-1 py-0.5 font-mono text-[9.5px] transition ${
                        isBound
                          ? 'border-[#181715] bg-[#181715] text-white'
                          : 'border-black/[0.09] bg-[#faf9f6] text-[#57554e] hover:border-black/[0.25]'
                      }`}
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
                        style={{ backgroundColor: tk.resolvedHex }}
                      />
                      <RawText>{tk.cssVar.replace(/^--/, '')}</RawText>
                    </button>
                  );
                })}
            </div>
          )}

          {semanticTokens.radii.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              {semanticTokens.radii.slice(0, 4).map((rt) => {
                const isBound = (styles.borderRadius || '').trim() === rt.varExpr;
                return (
                  <button
                    key={rt.cssVar}
                    type="button"
                    onClick={() => updateStyle('borderRadius', rt.varExpr, true)}
                    title={`${rt.varExpr} (${rt.rawValue})`}
                    className={`rounded-[4px] border px-1.5 py-0.5 font-mono text-[9.5px] transition ${
                      isBound
                        ? 'border-[#181715] bg-[#181715] text-white'
                        : 'border-black/[0.09] bg-[#faf9f6] text-[#57554e] hover:border-black/[0.25]'
                    }`}
                  >
                    <RawText>{rt.cssVar.replace(/^--/, '')}</RawText>
                  </button>
                );
              })}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">边框色</span>
              <div className="flex items-center gap-1.5 rounded-[6px] border border-black/[0.11] bg-white px-1.5 py-1">
                <ColorSwatchInput
                  value={resolveSwatchHex(styles.borderColor, '#d4d4d0')}
                  onBeginGesture={beginColorPickerGesture}
                  onScrubColor={(hex) => updateStyle('borderColor', hex, false, 'color')}
                  onEndGesture={endColorPickerGesture}
                />
                <input
                  value={styles.borderColor || ''}
                  onChange={(e) => updateStyle('borderColor', e.target.value, false)}
                  onBlur={flushPendingDraft}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      flushPendingDraft();
                    }
                  }}
                  placeholder="transparent"
                  className="w-full bg-transparent font-mono text-[10.5px] outline-none"
                />
              </div>
            </label>
            <label className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-[#68665f]">
                <span>不透明度</span>
                <span className="font-mono text-[10px] text-[#8a8880]">
                  {Math.round(opacityNumeric * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={opacityNumeric}
                onPointerDown={beginRangeSliderGesture}
                onMouseDown={beginRangeSliderGesture}
                onTouchStart={beginRangeSliderGesture}
                onChange={(e) => updateStyle('opacity', e.target.value, false, 'range')}
                onPointerUp={endRangeSliderGesture}
                onPointerCancel={endRangeSliderGesture}
                onBlur={endRangeSliderGesture}
                className="mt-1.5 w-full accent-[#181715]"
              />
            </label>
          </div>
          {semanticTokens.colors.some((tk) => tk.category === 'border' || tk.category === 'accent') && (
            <div className="flex flex-wrap items-center gap-1">
              {semanticTokens.colors
                .filter((tk) => tk.category === 'border' || tk.category === 'accent')
                .slice(0, 5)
                .map((tk) => {
                  const isBound = (styles.borderColor || '').trim() === tk.varExpr;
                  return (
                    <button
                      key={`bd-${tk.cssVar}`}
                      type="button"
                      onClick={() => updateStyle('borderColor', tk.varExpr, true)}
                      title={`${tk.varExpr} (${tk.resolvedHex})`}
                      className={`inline-flex items-center gap-1 rounded-[4px] border px-1 py-0.5 font-mono text-[9.5px] transition ${
                        isBound
                          ? 'border-[#181715] bg-[#181715] text-white'
                          : 'border-black/[0.09] bg-[#faf9f6] text-[#57554e] hover:border-black/[0.25]'
                      }`}
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
                        style={{ backgroundColor: tk.resolvedHex }}
                      />
                      <RawText>{tk.cssVar.replace(/^--/, '')}</RawText>
                    </button>
                  );
                })}
            </div>
          )}
        </section>

        {/* Spacing & Layout */}
        <section className="space-y-2 border-t border-black/[0.06] pt-3">
          <div className="text-[11px] font-medium text-[#68665f]">
            间距与布局
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">内边距</span>
              <input
                value={styles.padding || ''}
                onChange={(e) => updateStyle('padding', e.target.value, false)}
                onBlur={() => handleLengthBlur('padding')}
                onKeyDown={(e) => handleNumericKeyDown(e, 'padding', { defaultUnit: 'px' })}
                placeholder="12px 16px"
                className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-[#181715]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-[#68665f]">外边距</span>
              <input
                value={styles.margin || ''}
                onChange={(e) => updateStyle('margin', e.target.value, false)}
                onBlur={() => handleLengthBlur('margin')}
                onKeyDown={(e) =>
                  handleNumericKeyDown(e, 'margin', { defaultUnit: 'px', allowNegative: true })
                }
                placeholder="0px"
                className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-[#181715]"
              />
            </label>
          </div>

          {target.isLayoutContainer && (
            <>
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[11px] text-[#68665f]">排列方向</span>
                  <StudioSelect
                    size="sm"
                    value={styles.flexDirection || ''}
                    onChange={(e) => updateStyle('flexDirection', e.target.value, true)}
                    className="rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 text-[11px] transition focus-within:border-[#181715]"
                  >
                    <option value="">默认</option>
                    <option value="row">横向</option>
                    <option value="column">纵向</option>
                  </StudioSelect>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-[#68665f]">元素间距</span>
                  <input
                    value={styles.gap || ''}
                    onChange={(e) => updateStyle('gap', e.target.value, false)}
                    onBlur={() => handleLengthBlur('gap')}
                    onKeyDown={(e) => handleNumericKeyDown(e, 'gap', { defaultUnit: 'px' })}
                    placeholder="12px"
                    className="w-full rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 font-mono text-[11px] outline-none focus:border-[#181715]"
                  />
                </label>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[11px] text-[#68665f]">主轴对齐</span>
                  <StudioSelect
                    size="sm"
                    value={styles.justifyContent || ''}
                    onChange={(e) => updateStyle('justifyContent', e.target.value, true)}
                    className="rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 text-[11px] transition focus-within:border-[#181715]"
                  >
                    <option value="">默认</option>
                    <option value="flex-start">起点</option>
                    <option value="center">居中</option>
                    <option value="flex-end">终点</option>
                    <option value="space-between">两端</option>
                  </StudioSelect>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-[#68665f]">交叉对齐</span>
                  <StudioSelect
                    size="sm"
                    value={styles.alignItems || ''}
                    onChange={(e) => updateStyle('alignItems', e.target.value, true)}
                    className="rounded-[6px] border border-black/[0.11] bg-white px-2 py-1 text-[11px] transition focus-within:border-[#181715]"
                  >
                    <option value="">默认</option>
                    <option value="flex-start">起点</option>
                    <option value="center">居中</option>
                    <option value="flex-end">终点</option>
                    <option value="stretch">拉伸</option>
                  </StudioSelect>
                </label>
              </div>
            </>
          )}
        </section>

        {/* Design System Component Insertion & Workspace Brand Assets */}
        {!target.id.startsWith('od-dyn:') && (
          <section
            data-manual-edit-components-drawer="true"
            className="space-y-2 border-t border-black/[0.06] pt-3"
          >
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium text-[#68665f]">标准组件与品牌资产</span>
              {onOpenResourceDrawer ? (
                <button
                  type="button"
                  onClick={onOpenResourceDrawer}
                  className="inline-flex items-center gap-1 rounded-[5px] border border-black/[0.1] bg-[#faf9f6] px-1.5 py-0.5 text-[10px] font-medium text-[#181715] hover:border-black/[0.25]"
                >
                  <Package className="h-2.5 w-2.5" />
                  <span>资源抽屉 (⌘⇧L)</span>
                </button>
              ) : (
                onOpenBrandAssetsModal && (
                  <button
                    type="button"
                    onClick={onOpenBrandAssetsModal}
                    className="inline-flex items-center gap-1 rounded-[5px] border border-black/[0.1] bg-[#faf9f6] px-1.5 py-0.5 text-[10px] font-medium text-[#181715] hover:border-black/[0.25]"
                  >
                    <Palette className="h-2.5 w-2.5" />
                    <span>资产库 ({brandAssets.length})</span>
                  </button>
                )
              )}
            </div>

            <div className="flex items-center justify-between gap-1.5 text-[10.5px]">
              <span className="text-[#8a8880]">插入位置（可拖入画布）</span>
              <div className="inline-flex gap-0.5 rounded-[6px] border border-black/[0.09] bg-[#f4f3ef] p-[2px]">
                {(
                  [
                    { id: 'before', label: '前方' },
                    { id: 'inside', label: '内部' },
                    { id: 'after', label: '后方' },
                  ] as const
                ).map((pOpt) => (
                  <button
                    key={pOpt.id}
                    type="button"
                    onClick={() => setInsertPos(pOpt.id)}
                    className={`rounded-[3px] px-1.5 py-0.5 text-[10px] transition ${
                      insertPos === pOpt.id
                        ? 'bg-white font-medium text-[#181715] shadow-xs'
                        : 'text-[#68665f] hover:text-[#181715]'
                    }`}
                  >
                    {pOpt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-1.5">
              {insertableComponents.slice(0, 6).map((comp) => {
                const compTitle = isEn ? comp.enLabel : comp.label;
                return (
                  <div
                    key={comp.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(
                        'application/x-hidesign-component',
                        JSON.stringify({ html: comp.html, label: compTitle })
                      );
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    className="flex cursor-grab items-center justify-between gap-1.5 rounded-[6px] border border-black/[0.08] bg-[#faf9f6] px-2 py-1.5 text-[11px] hover:border-black/[0.22] active:cursor-grabbing"
                  >
                    <span className="truncate text-[#181715]">
                      <RawText>{compTitle}</RawText>
                    </span>
                    <button
                      type="button"
                      data-insert-ds-component={comp.id}
                      onClick={() => {
                        flushPendingDraft();
                        onApplyPatch(
                          {
                            id: target.id,
                            kind: 'insert-html',
                            position: insertPos,
                            html: comp.html,
                          },
                          isEn
                            ? `Insert component (${comp.enLabel})`
                            : `插入规范组件 (${comp.label})`,
                          contextKey
                        );
                      }}
                      className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-[#181715] px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-[#2e2c29]"
                    >
                      <Plus className="h-2.5 w-2.5" /> 插入
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>

      {/* Sticky Footer: Auto-Save Status + Undo / Redo / Reset */}
      <div className="flex items-center justify-between gap-2 border-t border-black/[0.06] bg-white px-3 py-2 max-sm:py-1.5">
        <div
          data-manual-edit-save-status={saveState}
          className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-[#68665f]"
        >
          {saveState === 'saving' ? (
            <>
              <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-500" />
              <span className="truncate">正在保存…</span>
            </>
          ) : saveState === 'saved' ? (
            <>
              <Check className="h-3 w-3 shrink-0 text-emerald-600" />
              <span className="truncate text-[#3d3d3a]">已自动保存</span>
            </>
          ) : (
            <>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500/80" />
              <span className="truncate">实时自动保存</span>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {(onUndo || onRedo) && (
            <>
              <button
                type="button"
                disabled={!canUndo && !pendingRef.current}
                onClick={() => {
                  flushPendingDraft();
                  onUndo?.();
                }}
                title="撤销 (⌘Z / Ctrl+Z)"
                aria-label="撤销"
                className="grid h-6 w-6 place-items-center rounded-[5px] border border-black/[0.09] text-[#57554e] transition hover:bg-[#f8f8f7] hover:text-[#181715] disabled:opacity-35"
              >
                <Undo2 className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={!canRedo}
                onClick={() => {
                  flushPendingDraft();
                  onRedo?.();
                }}
                title="重做 (⌘⇧Z / Ctrl+Y)"
                aria-label="重做"
                className="grid h-6 w-6 place-items-center rounded-[5px] border border-black/[0.09] text-[#57554e] transition hover:bg-[#f8f8f7] hover:text-[#181715] disabled:opacity-35"
              >
                <Redo2 className="h-3 w-3" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={resetToSelectionBaseline}
            disabled={!canResetElement}
            title="还原此元素到选中前状态"
            className="inline-flex h-6 items-center gap-1 rounded-[5px] border border-black/[0.09] px-2 text-[11px] text-[#666560] transition hover:bg-[#f8f8f7] hover:text-[#181715] disabled:opacity-35"
          >
            <RotateCcw className="h-2.5 w-2.5" /> 重置
          </button>
        </div>
      </div>
      </aside>
    </>
  );
});
ManualEditPanel.displayName = 'ManualEditPanel';
