import { AsyncLocalStorage } from 'node:async_hooks';
import { streamText, tool, type CoreMessage } from 'ai';
import { z } from 'zod';
import {
  buildWireframePromptDirective,
  countSemanticSketchElementsFromArray,
  countSketchScreenFrames,
  deleteScreenFromProject,
  ensureSnapshotBeforeOverwrite,
  evaluateStageWorkflow,
  extractLiveSketchElements,
  extractPrototypeStructureDigest,
  formatAntiSlopWarningsForAgent,
  formatIdeaFeatureActionLabel,
  formatModelDisplayLabel,
  getAiProviderShortTag,
  getArtifactVersionKey,
  getEffectiveIdeaScope,
  getWireframeTemplatePreset,
  isLocalCliProvider,
  lintPrototypeAntiSlop,
  LOCAL_CLI_DEFAULT_MODEL,
  markPrototypeSynced,
  markReverseSyncedFromPrototype,
  markSketchSyncedWithIdea,
  normalizeFreedrawSketchScene,
  normalizeLegacyIdeaTraceLabel,
  normalizeProjectScreens,
  normalizeProjectWireframeCompat,
  normalizePrototypeArchitecture,
  normalizeScreenFilePath,
  normalizeUiLocale,
  type UiLocale,
  parseNavTarget,
  prepareStageSyncBeforeActiveDesignSystemEdit,
  prepareStageSyncBeforeCustomDesignSystemEdit,
  prepareStageSyncBeforeDesignSystemMutation,
  prepareStageSyncBeforeIdeaMutation,
  prepareStageSyncBeforePrototypeMutation,
  prepareStageSyncBeforeSketchMutation,
  reorderProjectScreens,
  resolveActiveBranchName,
  resolveEffectivePrototypeArchitecture,
  resolveEntryScreenFilePath,
  resolveParentVersionId,
  resolveWireframeConfig,
  rewriteScreenReferencesInProject,
  sanitizeAssistantReply,
  sanitizeExcalidrawSceneJson,
  sanitizeIdeaFeatureTag,
  sanitizeIdeaFeatureTitle,
  sanitizeSketchLabel,
  scanPrototypeScreenLinks,
  STAGE_META,
  stripLeakedStagePrefix,
  translateUiText,
  type AgentRunRequest,
  type AgentRunResponse,
  type AgentStreamEvent,
  type AgentToolStepRecord,
  type AntiSlopFinding,
  type AssetCatalog,
  type ByokProviderConfig,
  type ChatTurnRecord,
  type CritiqueItemRecord,
  type DesignSystemCatalogItem,
  type EffectiveIdeaScope,
  type FreeformSketchElement,
  type ProjectRecord,
  type PrototypeConfig,
  type SketchArrowhead,
  type SketchFillStyle,
  type SketchStrokeStyle,
  type SketchTextAlign,
  type SketchVerticalAlign,
  type StageActionProposal,
  buildSnapshotResourceLock,
  dehydrateBrandAssetDataUrlsForPrompt,
  formatBrandAssetsForAgentPrompt,
  rehydrateBrandAssetUrisInHtml,
  resolveWorkspaceResourceByUri,
  validateResourceUrisInPrototypeHtml,
  WORKSPACE_RESOURCE_KINDS,
  type DesignSystemLinkedResources,
  type StageMode,
  type TensionCard,
  type VersionActorInfo,
  type WorkspaceBrandAssetRecord,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import {
  listWorkspaceBrandAssets,
  listWorkspaceBrandKits,
  listWorkspaceResources,
} from '@hidesign/db';
import {
  buildProgressiveResourceAgentPrompt,
  CROSS_STAGE_RESOURCE_TOOLS,
  executeBindProjectResourcesTool,
  executeInspectResourceTool,
  executeSaveBrandKitTool,
  executeSaveWorkspaceResourceTool,
  executeSearchResourcesTool,
  formatMentionedResourceContextNote,
  lintGlossaryForbiddenTerms,
  pinResourcesIntoProjectLock,
  pruneStaleProjectResourceLocks,
  resolveActiveProjectResourceBundle,
  resolveAndSyncDesignSystemLinkedResources,
  SAVE_BRAND_KIT_PARAMETERS,
  SAVE_WORKSPACE_RESOURCE_PARAMETERS,
} from './resourceAgentContext';
export { countSketchScreenFrames, sanitizeSketchLabel };
import {
  buildDesignSystemPromptContext,
  createCustomDesignSystem,
  distillTokensCssForPrompt,
  formatAvailableDesignSystemsForPrompt,
  loadAssetCatalog,
  loadCraftGuide,
  loadDesignSystemBundle,
  loadStageSkillPrompt,
  loadTemplateGuide,
  resolveValidDesignSystemSlug,
  updateCustomDesignSystem,
} from './assetsLoader';
import { runLocalCliAgentStream } from './localCliRunner';
import { getLocalCliAccessPolicy } from './localCliRuntime';
import { startLocalMcpServer, type AgentToolDefinition } from './localMcpServer';
import {
  applyHtmlNodePatch,
  applyHtmlPatchOperations,
  applySearchReplacePatch,
  formatCurrentHtmlForPrompt,
  readHtmlSlice,
  summarizeHtmlStructureIndex,
  validateModuleScriptSyntax,
  type HtmlPatchOperationItem,
} from './htmlPatchAndOutline';
import {
  formatModelErrorForUser,
  isImageUnsupportedError,
  isRetryableFailoverModelError,
  resolveModelRuntime,
  resolveRecommendedMaxOutputTokens,
  shouldUseExplicitPromptCacheControl,
  wrapLanguageModelWithMaxTokensFallback,
  type ResolvedModel,
  type ResolvedModelTarget,
} from './modelRouter';
import { createThrottledWriteHtmlPreviewController } from './writeHtmlStreamParser';
export {
  applyHtmlNodePatch,
  applyHtmlPatchOperations,
  applySearchReplacePatch,
  formatCurrentHtmlForPrompt,
  readHtmlSlice,
  summarizeHtmlStructureIndex,
  validateModuleScriptSyntax,
};
import { extractDesignSystemFromWebsite } from './websiteDesignExtractor';

const STAGE_PREFIX_TARGETS = [
  '[stage: idea]',
  '[stage: sketch]',
  '[stage: prototype]',
  '[stage:idea]',
  '[stage:sketch]',
  '[stage:prototype]',
];

function isPartialStageTagPrefix(candidate: string): boolean {
  if (!candidate.startsWith('[')) return false;
  const normalized = candidate.toLowerCase().replace(/^\[stage:\s+/, '[stage: ');
  return STAGE_PREFIX_TARGETS.some((target) => target.startsWith(normalized));
}

/**
 * Stateful streaming prefix filter that strips accidental leading `[Stage: idea|sketch|prototype]`
 * echoes across arbitrarily split LLM text tokens without adding latency to normal replies.
 */
export function createStreamPrefixSanitizer(): {
  push: (chunk: string) => string;
  flush: () => string;
  reset: () => void;
} {
  let buffering = true;
  let strippedAnyTag = false;
  let buf = '';

  return {
    push(chunk: string): string {
      if (!chunk) return '';
      if (!buffering) return chunk;
      buf += chunk;
      if (strippedAnyTag) {
        buf = buf.replace(/^[ \t]+/, '');
      }
      // Strip any complete leading [Stage: ...] tag(s) plus following spaces
      const stripped = stripLeakedStagePrefix(buf);
      if (stripped !== buf) {
        strippedAnyTag = true;
        buf = stripped.replace(/^[ \t]+/, '');
        const rest = buf.replace(/^\s+/, '');
        if (!rest && buf.length < 16) return '';
        if (rest && buf.length <= 32 && isPartialStageTagPrefix(rest)) {
          return '';
        }
        buffering = false;
        const out = buf;
        buf = '';
        return out;
      }
      const trimmed = buf.replace(/^\s+/, '');
      if (!trimmed && buf.length < 16) return '';
      if (buf.length <= 32 && isPartialStageTagPrefix(trimmed)) {
        return '';
      }
      buffering = false;
      const out = buf;
      buf = '';
      return out;
    },
    flush(): string {
      if (!buffering || !buf) return '';
      const out = strippedAnyTag
        ? stripLeakedStagePrefix(buf).replace(/^[ \t]+/, '')
        : stripLeakedStagePrefix(buf);
      buf = '';
      // Do not permanently disable prefix stripping if only whitespace was flushed (e.g. before a tool call)
      if (out.trim().length > 0) {
        buffering = false;
        return out;
      }
      return '';
    },
    reset(): void {
      buffering = true;
      strippedAnyTag = false;
      buf = '';
    },
  };
}

export function extractHtmlBlock(text: string): string | null {
  const fenced = text.match(/```html\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  if (/<!doctype html/i.test(text) && /<\/html>/i.test(text)) {
    const start = text.search(/<!doctype html/i);
    const end = text.lastIndexOf('</html>') + '</html>'.length;
    return text.slice(start, end).trim();
  }
  return null;
}

/**
 * Builds clean multi-turn CoreMessage history from persisted project messages so the cloud LLM
 * retains stage-weighted conversational context without orphan failed-turn pollution or token blowup.
 */
export function buildConversationHistory(
  messages: ChatTurnRecord[],
  activeStageOrMax?: StageMode | number,
  maxTurnsArg = 12
): CoreMessage[] {
  const activeStage: StageMode | undefined =
    typeof activeStageOrMax === 'string' ? activeStageOrMax : undefined;
  const maxTurns = typeof activeStageOrMax === 'number' ? activeStageOrMax : maxTurnsArg;
  // Strip failed assistant turns AND the immediately preceding orphan user prompt that triggered them
  const cleaned: ChatTurnRecord[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.error) continue;
    const nextMsg = messages[i + 1];
    if (m.role === 'user' && nextMsg && nextMsg.role === 'assistant' && nextMsg.error) {
      continue;
    }
    cleaned.push(m);
  }

  let selected: ChatTurnRecord[];
  if (!activeStage || cleaned.length <= maxTurns) {
    selected = cleaned.slice(-maxTurns);
  } else {
    const activeIndices: number[] = [];
    const otherIndices: number[] = [];
    for (let i = 0; i < cleaned.length; i += 1) {
      if ((cleaned[i].stage || 'idea') === activeStage) {
        activeIndices.push(i);
      } else {
        otherIndices.push(i);
      }
    }
    const activeTarget = Math.min(8, Math.ceil(maxTurns * 0.67));
    const chosenSet = new Set<number>();
    const pickedActive = activeIndices.slice(-activeTarget);
    pickedActive.forEach((idx) => chosenSet.add(idx));
    const remainingForOther = Math.max(0, maxTurns - chosenSet.size);
    const pickedOther = otherIndices.slice(-remainingForOther);
    pickedOther.forEach((idx) => chosenSet.add(idx));
    if (chosenSet.size < maxTurns) {
      for (let i = cleaned.length - 1; i >= 0 && chosenSet.size < maxTurns; i -= 1) {
        chosenSet.add(i);
      }
    }
    selected = Array.from(chosenSet)
      .sort((a, b) => a - b)
      .map((idx) => cleaned[idx]);
  }

  const out: CoreMessage[] = [];
  for (const m of selected) {
    const contentText = (m.content || '').trim();
    if (!contentText) continue;
    const stageTag = `[Stage: ${m.stage || 'idea'}]`;
    if (m.role === 'user') {
      const extras = [
        stageTag,
        m.quotedContext ? `[Quoted: ${m.quotedContext.slice(0, 180)}]` : '',
        m.contextRefs?.length
          ? `[Refs: ${m.contextRefs.map((r) => `@${r.label}`).join(', ')}]`
          : '',
      ]
        .filter(Boolean)
        .join(' ');
      out.push({
        role: 'user',
        content: `${extras}\n${contentText.slice(0, 1200)}`,
      });
    } else {
      const actionSummary =
        m.actionsTaken && m.actionsTaken.length > 0
          ? `\n[Executed: ${m.actionsTaken.map(normalizeLegacyIdeaTraceLabel).join('; ')}]`
          : '';
      const proposalSummary = m.stageProposal
        ? `\n[Proposed Stage Action: ${m.stageProposal.actionKind} -> ${m.stageProposal.targetStage} (${m.stageProposal.buttonLabel})]`
        : '';
      out.push({
        role: 'assistant',
        content: `${stageTag} ${contentText.slice(0, 1200)}${actionSummary}${proposalSummary}`,
      });
    }
  }
  return out;
}

/** Maximum Excalidraw elements accepted per single `generate_wireframe_sketch` call (supports rich 3–5 screen flows). */
export const MAX_AGENT_SKETCH_ELEMENTS = 500;
/** Maximum cumulative Excalidraw elements on a canvas across incremental `mode="append"` calls. */
export const MAX_TOTAL_SKETCH_ELEMENTS = 1000;

/**
 * Normalizes freeform AI-authored Excalidraw wireframe elements into valid `convertToExcalidrawElements`
 * skeletons honoring the active `wireframeTemplateSlug` aesthetic (sketch vs greybox vs annotated).
 */
export interface AgentSketchInputElement {
  type?: string | null;
  x?: number | null;
  y?: number | null;
  width?: number | null;
  height?: number | null;
  points?: Array<readonly [number, number] | number[]> | null;
  label?: string | null;
  text?: string | null;
  strokeColor?: string | null;
  textColor?: string | null;
  labelColor?: string | null;
  backgroundColor?: string | null;
  fillStyle?: string | null;
  strokeStyle?: string | null;
  strokeWidth?: number | null;
  roughness?: number | null;
  opacity?: number | null;
  fontSize?: number | null;
  fontFamily?: string | number | null;
  textAlign?: string | null;
  verticalAlign?: string | null;
  roundness?: boolean | number | Record<string, unknown> | null;
  startArrowhead?: string | null;
  endArrowhead?: string | null;
}

export interface CurrentDateContext {
  isoDate: string;
  zhDate: string;
  year: number;
}

/**
 * Formats the real current date (Asia/Shanghai default) so all Agent stages ground
 * schedules, calendars, episodes, and timelines in today instead of stale LLM training dates.
 */
export function formatCurrentDateContext(now = new Date()): CurrentDateContext {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const y = Number(parts.find((p) => p.type === 'year')?.value || now.getFullYear());
    const m = parts.find((p) => p.type === 'month')?.value || String(now.getMonth() + 1).padStart(2, '0');
    const d = parts.find((p) => p.type === 'day')?.value || String(now.getDate()).padStart(2, '0');
    const weekday = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      weekday: 'long',
    }).format(now);
    return {
      isoDate: `${y}-${m}-${d}`,
      zhDate: `${y}年${Number(m)}月${Number(d)}日 ${weekday}`,
      year: y,
    };
  } catch {
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return {
      isoDate: `${y}-${m}-${d}`,
      zhDate: `${y}年${Number(m)}月${Number(d)}日`,
      year: y,
    };
  }
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clampCoord(value: number): number {
  return Math.max(-50000, Math.min(50000, Math.round(value)));
}

function normalizeSketchStrokeStyle(
  raw: string | null | undefined,
  fallback: SketchStrokeStyle
): SketchStrokeStyle {
  const cleaned = String(raw || '').toLowerCase().trim();
  if (cleaned === 'dashed' || cleaned === 'dash') return 'dashed';
  if (cleaned === 'dotted' || cleaned === 'dot') return 'dotted';
  if (cleaned === 'solid') return 'solid';
  return fallback;
}

function normalizeSketchFillStyle(
  raw: string | null | undefined
): { value: SketchFillStyle | null; isNone: boolean } {
  const cleaned = String(raw || '').toLowerCase().trim();
  if (!cleaned) return { value: null, isNone: false };
  if (cleaned === 'none' || cleaned === 'transparent') {
    return { value: 'solid', isNone: true };
  }
  if (cleaned === 'solid') return { value: 'solid', isNone: false };
  if (cleaned === 'hachure' || cleaned === 'hatch' || cleaned === 'hatched' || cleaned === 'diagonal') {
    return { value: 'hachure', isNone: false };
  }
  if (cleaned === 'cross-hatch' || cleaned === 'crosshatch') {
    return { value: 'cross-hatch', isNone: false };
  }
  if (cleaned === 'zigzag') return { value: 'zigzag', isNone: false };
  return { value: null, isNone: false };
}

function normalizeSketchFontFamily(raw: string | number | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const num = toFiniteNumber(raw);
  if (num !== null) {
    const rounded = Math.round(num);
    if (rounded === 1 || rounded === 2 || rounded === 3 || (rounded >= 5 && rounded <= 9)) {
      return rounded;
    }
    return undefined;
  }
  const cleaned = String(raw).toLowerCase().trim();
  if (
    cleaned === 'hand' ||
    cleaned === 'hand-drawn' ||
    cleaned === 'handdrawn' ||
    cleaned === 'excalifont' ||
    cleaned === 'virgil' ||
    cleaned === 'marker' ||
    cleaned === 'sketch'
  ) {
    return 5;
  }
  if (
    cleaned === 'sans' ||
    cleaned === 'normal' ||
    cleaned === 'helvetica' ||
    cleaned === 'nunito' ||
    cleaned === 'clean' ||
    cleaned === 'system' ||
    cleaned === 'inter'
  ) {
    return 2;
  }
  if (cleaned === 'mono' || cleaned === 'monospace' || cleaned === 'code' || cleaned === 'cascadia') {
    return 3;
  }
  return undefined;
}

function normalizeSketchTextAlign(raw: string | null | undefined): SketchTextAlign | undefined {
  const cleaned = String(raw || '').toLowerCase().trim();
  if (cleaned === 'left' || cleaned === 'start') return 'left';
  if (cleaned === 'center' || cleaned === 'middle') return 'center';
  if (cleaned === 'right' || cleaned === 'end') return 'right';
  return undefined;
}

function normalizeSketchVerticalAlign(
  raw: string | null | undefined
): SketchVerticalAlign | undefined {
  const cleaned = String(raw || '').toLowerCase().trim();
  if (cleaned === 'top' || cleaned === 'start') return 'top';
  if (cleaned === 'middle' || cleaned === 'center') return 'middle';
  if (cleaned === 'bottom' || cleaned === 'end') return 'bottom';
  return undefined;
}

function normalizeSketchOpacity(raw: number | null | undefined): number | undefined {
  const num = toFiniteNumber(raw);
  if (num === null) return undefined;
  const scaled = num > 0 && num <= 1 ? Math.round(num * 100) : Math.round(num);
  return Math.max(10, Math.min(100, scaled));
}

function normalizeSketchArrowhead(raw: string | null | undefined): SketchArrowhead | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const cleaned = String(raw).toLowerCase().trim();
  if (!cleaned) return undefined;
  if (cleaned === 'none' || cleaned === 'null') return null;
  if (cleaned === 'arrow' || cleaned === 'bar' || cleaned === 'dot' || cleaned === 'triangle') {
    return cleaned;
  }
  return undefined;
}

function parseHexLuminance(color: string | null | undefined): number | null {
  const raw = String(color || '').trim();
  if (!raw.startsWith('#')) return null;
  const hex = raw.slice(1);
  let r: number;
  let g: number;
  let b: number;
  if (hex.length === 3 || hex.length === 4) {
    r = parseInt(hex[0] + hex[0], 16);
    g = parseInt(hex[1] + hex[1], 16);
    b = parseInt(hex[2] + hex[2], 16);
  } else if (hex.length === 6 || hex.length === 8) {
    r = parseInt(hex.slice(0, 2), 16);
    g = parseInt(hex.slice(2, 4), 16);
    b = parseInt(hex.slice(4, 6), 16);
  } else {
    return null;
  }
  if ([r, g, b].some(Number.isNaN)) return null;
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function computeContrastRatio(lumA: number, lumB: number): number {
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function isPlainWhiteOrTransparent(color: string): boolean {
  const lower = color.trim().toLowerCase();
  return (
    !lower ||
    lower === 'transparent' ||
    lower === 'none' ||
    lower === '#fff' ||
    lower === '#ffffff'
  );
}

function normalizeLinearPoints(
  rawPoints: AgentSketchInputElement['points'],
  x: number,
  y: number,
  fallbackDx: number,
  fallbackDy: number
): { x: number; y: number; points: Array<[number, number]>; width: number; height: number } {
  const parsed: Array<[number, number]> = [];
  if (Array.isArray(rawPoints)) {
    for (const pt of rawPoints.slice(0, 24)) {
      if (Array.isArray(pt) && pt.length >= 2) {
        const px = toFiniteNumber(pt[0]);
        const py = toFiniteNumber(pt[1]);
        if (px !== null && py !== null) {
          parsed.push([Math.round(px), Math.round(py)]);
        }
      }
    }
  }

  let originX = x;
  let originY = y;
  let points: Array<[number, number]>;
  if (parsed.length >= 2) {
    const [p0x, p0y] = parsed[0];
    const rel = parsed.map(([px, py]): [number, number] => [px - p0x, py - p0y]);
    const isDegenerate = rel.every(([px, py]) => px === 0 && py === 0);
    if (!isDegenerate) {
      originX = clampCoord(x + p0x);
      originY = clampCoord(y + p0y);
      points = rel;
    } else {
      points = [
        [0, 0],
        [Math.round(fallbackDx) || 80, Math.round(fallbackDy)],
      ];
    }
  } else {
    points = [
      [0, 0],
      [Math.round(fallbackDx), Math.round(fallbackDy)],
    ];
  }

  let minX = 0;
  let maxX = 0;
  let minY = 0;
  let maxY = 0;
  for (const [px, py] of points) {
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }

  return {
    x: originX,
    y: originY,
    points,
    width: Math.abs(maxX - minX),
    height: Math.abs(maxY - minY),
  };
}

export function normalizeAgentSketchElements(
  rawElements: AgentSketchInputElement[],
  templateSlug = 'wireframe-sketch',
  now = new Date(),
  maxElements = MAX_AGENT_SKETCH_ELEMENTS
): Record<string, unknown>[] {
  const preset = getWireframeTemplatePreset(templateSlug);
  const safeLimit = Math.max(1, Math.min(MAX_TOTAL_SKETCH_ELEMENTS, Math.round(maxElements)));

  const normalized: Record<string, unknown>[] = [];
  for (const item of rawElements.slice(0, safeLimit)) {
    if (normalized.length >= safeLimit) break;
    if (!item || typeof item !== 'object') continue;
    const rawType = String(item.type || 'rectangle').toLowerCase().trim();
    const mappedType: FreeformSketchElement['type'] =
      rawType === 'text' || rawType === 'label' || rawType === 'heading' || rawType === 'note'
        ? 'text'
        : rawType === 'arrow' || rawType === 'connector'
          ? 'arrow'
          : rawType === 'line' || rawType === 'divider' || rawType === 'rule'
            ? 'line'
            : rawType === 'ellipse' ||
                rawType === 'circle' ||
                rawType === 'oval' ||
                rawType === 'dot' ||
                rawType === 'avatar' ||
                rawType === 'pin'
              ? 'ellipse'
              : rawType === 'diamond' || rawType === 'decision'
                ? 'diamond'
                : 'rectangle';

    const x = clampCoord(toFiniteNumber(item.x) ?? 80);
    const y = clampCoord(toFiniteNumber(item.y) ?? 80);
    const strokeColor = item.strokeColor?.trim() || preset.defaultStrokeColor;
    const explicitTextColor = (item.textColor || item.labelColor || '').trim() || undefined;
    const rNum = toFiniteNumber(item.roughness);
    const roughness = rNum !== null ? Math.max(0, Math.min(2, Math.round(rNum))) : preset.defaultRoughness;
    const swNum = toFiniteNumber(item.strokeWidth);
    const strokeWidth =
      swNum !== null && swNum > 0
        ? Math.max(1, Math.min(4, Math.round(swNum * 2) / 2))
        : preset.defaultStrokeWidth;
    const opacity = normalizeSketchOpacity(item.opacity);
    const explicitFontSizeNum = toFiniteNumber(item.fontSize);
    const explicitFontSize =
      explicitFontSizeNum !== null && explicitFontSizeNum >= 10 && explicitFontSizeNum <= 64
        ? Math.round(explicitFontSizeNum)
        : undefined;
    const explicitFontFamily = normalizeSketchFontFamily(item.fontFamily);
    const explicitTextAlign = normalizeSketchTextAlign(item.textAlign);
    const explicitVerticalAlign = normalizeSketchVerticalAlign(item.verticalAlign);

    if (mappedType === 'text') {
      const rawTextVal = (item.text || item.label || '').trim();
      const textVal = sanitizeSketchLabel(rawTextVal, now);
      if (!textVal) continue;
      const safeTextStroke =
        explicitTextColor ||
        (strokeColor.trim().toLowerCase() === 'transparent' ? preset.defaultStrokeColor : strokeColor);
      const textEl: Record<string, unknown> = {
        type: 'text',
        x,
        y,
        text: textVal,
        fontSize: explicitFontSize ?? 16,
        fontFamily: explicitFontFamily ?? preset.defaultFontFamily,
        textAlign: explicitTextAlign ?? 'left',
        strokeColor: safeTextStroke,
      };
      if (opacity !== undefined) {
        textEl.opacity = opacity;
      }
      normalized.push(textEl);
      continue;
    }

    if (mappedType === 'arrow' || mappedType === 'line') {
      const dx = toFiniteNumber(item.width) ?? 80;
      const dy = toFiniteNumber(item.height) ?? 0;
      const geom = normalizeLinearPoints(item.points, x, y, dx, dy);
      const rawLinearLabel = (item.label || item.text || '').trim();
      const arrowLabel = rawLinearLabel ? sanitizeSketchLabel(rawLinearLabel, now) : '';
      const linearStrokeStyle = normalizeSketchStrokeStyle(
        item.strokeStyle,
        mappedType === 'arrow' ? preset.defaultArrowStrokeStyle : 'solid'
      );
      const linearEl: Record<string, unknown> = {
        type: mappedType,
        x: geom.x,
        y: geom.y,
        width: geom.width,
        height: geom.height,
        points: geom.points,
        strokeColor:
          item.strokeColor?.trim() ||
          (mappedType === 'arrow' ? preset.defaultArrowStrokeColor : '#737373'),
        strokeStyle: linearStrokeStyle,
        strokeWidth,
        roughness,
      };
      if (opacity !== undefined) {
        linearEl.opacity = opacity;
      }
      if (mappedType === 'arrow') {
        const startHead = normalizeSketchArrowhead(item.startArrowhead);
        const endHead = normalizeSketchArrowhead(item.endArrowhead);
        if (startHead !== undefined) linearEl.startArrowhead = startHead;
        if (endHead !== undefined) linearEl.endArrowhead = endHead;
        if (arrowLabel) {
          const labelObj: Record<string, unknown> = { text: arrowLabel };
          if (explicitFontSize !== undefined) labelObj.fontSize = explicitFontSize;
          if (explicitFontFamily !== undefined) labelObj.fontFamily = explicitFontFamily;
          if (explicitTextAlign !== undefined) labelObj.textAlign = explicitTextAlign;
          if (explicitTextColor) {
            labelObj.strokeColor = explicitTextColor;
          } else {
            const rawArrowStroke = String(linearEl.strokeColor || preset.defaultArrowStrokeColor);
            const arrowStrokeLum = parseHexLuminance(rawArrowStroke);
            if (
              rawArrowStroke.trim().toLowerCase() === 'transparent' ||
              (arrowStrokeLum !== null && computeContrastRatio(arrowStrokeLum, 0.96) < 3.2)
            ) {
              labelObj.strokeColor = '#2b2b28';
            }
          }
          linearEl.label = labelObj;
        }
        normalized.push(linearEl);
      } else {
        normalized.push(linearEl);
        // Excalidraw convertToExcalidrawElements ignores `label` on `type: "line"`,
        // so emit a centered sibling `text` element above the midpoint to preserve line labels.
        if (arrowLabel && normalized.length < safeLimit) {
          const firstPt = geom.points[0] || [0, 0];
          const lastPt = geom.points[geom.points.length - 1] || [0, 0];
          const labelFontSize = explicitFontSize ?? 13;
          const rawLineStroke = String(linearEl.strokeColor || '#737373');
          const lineStrokeLum = parseHexLuminance(rawLineStroke);
          const safeLineLabelColor =
            explicitTextColor ||
            (rawLineStroke.trim().toLowerCase() === 'transparent' ||
            (lineStrokeLum !== null && computeContrastRatio(lineStrokeLum, 0.96) < 3.2)
              ? '#2b2b28'
              : rawLineStroke);
          const lineLabelEl: Record<string, unknown> = {
            type: 'text',
            x: clampCoord(geom.x + (firstPt[0] + lastPt[0]) / 2),
            y: clampCoord(geom.y + (firstPt[1] + lastPt[1]) / 2 - labelFontSize * 1.2),
            text: arrowLabel,
            fontSize: labelFontSize,
            fontFamily: explicitFontFamily ?? preset.defaultFontFamily,
            textAlign: explicitTextAlign ?? 'center',
            strokeColor: safeLineLabelColor,
          };
          if (opacity !== undefined) {
            lineLabelEl.opacity = opacity;
          }
          normalized.push(lineLabelEl);
        }
      }
      continue;
    }

    const rawLabelText = (item.label || item.text || '').trim();
    const labelText = sanitizeSketchLabel(rawLabelText, now);
    const minW = labelText ? 24 : 6;
    const minH = labelText ? 22 : 4;
    const defaultW = mappedType === 'ellipse' ? 60 : 240;
    const defaultH = mappedType === 'ellipse' ? 60 : 120;
    const wNum = toFiniteNumber(item.width);
    const hNum = toFiniteNumber(item.height);
    const width = Math.max(minW, Math.min(2400, Math.round(wNum ?? defaultW)));
    const height = Math.max(minH, Math.min(2000, Math.round(hNum ?? defaultH)));

    // Drop standalone decorative metadata stamp pill boxes (e.g. a small box solely labeled "WIREFRAME v0.1" or "2024-06-11 / LO-FI")
    if (rawLabelText && !labelText && width <= 520 && height <= 72) {
      continue;
    }

    const parsedFill = normalizeSketchFillStyle(item.fillStyle);
    const explicitBg = item.backgroundColor?.trim();
    const backgroundColor =
      explicitBg || (parsedFill.isNone ? 'transparent' : preset.defaultBackgroundColor);
    const rawBgLum = parseHexLuminance(backgroundColor);
    const isDarkFill = rawBgLum !== null && rawBgLum < 0.22;
    const isLargeFrame = width >= 320 && height >= 320;
    // Never auto-hatch dark solid CTAs/pins (e.g. #1c1b1a) so their inverted white labels stay crisp
    const fillStyle: SketchFillStyle =
      parsedFill.value ??
      (!isLargeFrame &&
      !isDarkFill &&
      !isPlainWhiteOrTransparent(backgroundColor) &&
      preset.accentFillStyle !== preset.defaultFillStyle
        ? preset.accentFillStyle
        : preset.defaultFillStyle);
    const strokeStyle = normalizeSketchStrokeStyle(item.strokeStyle, 'solid');

    const shape: Record<string, unknown> = {
      type: mappedType,
      x,
      y,
      width,
      height,
      strokeColor,
      backgroundColor,
      fillStyle,
      strokeStyle,
      strokeWidth,
      roughness,
    };
    if (opacity !== undefined) {
      shape.opacity = opacity;
    }
    const wantsRound = item.roundness !== false && item.roundness !== 0 && item.roundness !== null;
    if (wantsRound && mappedType === 'rectangle') {
      shape.roundness = { type: 3 };
    }
    if (labelText) {
      const labelObj: Record<string, unknown> = { text: labelText };
      if (explicitFontSize !== undefined) labelObj.fontSize = explicitFontSize;
      if (explicitFontFamily !== undefined) labelObj.fontFamily = explicitFontFamily;
      if (explicitTextAlign !== undefined) labelObj.textAlign = explicitTextAlign;
      if (explicitVerticalAlign !== undefined) labelObj.verticalAlign = explicitVerticalAlign;
      if (explicitTextColor) {
        labelObj.strokeColor = explicitTextColor;
      } else {
        const bgLum = fillStyle === 'solid' ? rawBgLum : null;
        const strokeLum = parseHexLuminance(strokeColor);
        const strokeIsTransparent = strokeColor.trim().toLowerCase() === 'transparent';
        if (bgLum !== null && bgLum < 0.22) {
          if (
            strokeIsTransparent ||
            strokeLum === null ||
            computeContrastRatio(strokeLum, bgLum) < 4.5
          ) {
            labelObj.strokeColor = '#ffffff';
          }
        } else {
          const surfaceLum = bgLum ?? 0.92;
          if (
            strokeIsTransparent ||
            (strokeLum !== null && computeContrastRatio(strokeLum, surfaceLum) < 3.2)
          ) {
            labelObj.strokeColor = '#2b2b28';
          }
        }
      }
      shape.label = labelObj;
    }
    normalized.push(shape);
  }
  return normalized;
}

export interface GeneratedSketchSceneResult {
  sceneJson: string;
  addedCount: number;
  totalCount: number;
  semanticCount: number;
  truncatedCount: number;
  mode: 'replace' | 'append';
  warning?: string;
}

/**
 * Builds the persisted Excalidraw scene JSON from `generate_wireframe_sketch` output:
 * - Applies template-accurate canvas `appState` (graph paper grid, neutral blueprint bg, font & roughness defaults).
 * - Supports both full `replace` and incremental `append` onto existing hydrated/skeleton scenes.
 * - Surfaces explicit `truncatedCount` + actionable `warning` instead of silently dropping elements.
 */
export function buildGeneratedSketchScene(opts: {
  rawElements: AgentSketchInputElement[];
  templateSlug?: string | null;
  mode?: 'replace' | 'append';
  existingSceneJson?: string | null;
  now?: Date;
}): GeneratedSketchSceneResult {
  const mode: 'replace' | 'append' = opts.mode === 'append' ? 'append' : 'replace';
  const templateSlug = opts.templateSlug || 'wireframe-sketch';
  const preset = getWireframeTemplatePreset(templateSlug);

  const perCallDropped = Math.max(0, opts.rawElements.length - MAX_AGENT_SKETCH_ELEMENTS);
  const normalizedNew = normalizeAgentSketchElements(
    opts.rawElements,
    templateSlug,
    opts.now,
    MAX_AGENT_SKETCH_ELEMENTS
  );

  let combinedElements: unknown[] = normalizedNew;
  let addedCount = normalizedNew.length;
  let totalCapDropped = 0;
  let appState: Record<string, unknown> = { ...preset.canvasAppState };
  let files: Record<string, unknown> = {};

  if (mode === 'append' && opts.existingSceneJson) {
    const cleanedExistingJson = sanitizeExcalidrawSceneJson(opts.existingSceneJson, opts.now).json;
    let existingParsed: Record<string, unknown> | null = null;
    try {
      const candidate = JSON.parse(cleanedExistingJson) as unknown;
      if (candidate && typeof candidate === 'object') {
        existingParsed = candidate as Record<string, unknown>;
      }
    } catch {
      existingParsed = null;
    }
    const existingLive = extractLiveSketchElements(cleanedExistingJson);
    if (existingLive.length > 0) {
      const remainingBudget = Math.max(0, MAX_TOTAL_SKETCH_ELEMENTS - existingLive.length);
      const appended = normalizedNew.slice(0, remainingBudget);
      totalCapDropped = Math.max(0, normalizedNew.length - appended.length);
      addedCount = appended.length;
      combinedElements = [...existingLive, ...appended];
      if (existingParsed?.appState && typeof existingParsed.appState === 'object') {
        appState = {
          ...preset.canvasAppState,
          ...(existingParsed.appState as Record<string, unknown>),
        };
      }
      if (existingParsed?.files && typeof existingParsed.files === 'object') {
        files = existingParsed.files as Record<string, unknown>;
      }
    }
  }

  const truncatedCount = perCallDropped + totalCapDropped;
  let warning: string | undefined;
  if (totalCapDropped > 0) {
    warning = `Canvas reached max capacity (${MAX_TOTAL_SKETCH_ELEMENTS} elements); ${truncatedCount} element(s) omitted. Simplify redundant decorative shapes before adding more.`;
  } else if (perCallDropped > 0) {
    warning = `Exceeded single-call limit (${MAX_AGENT_SKETCH_ELEMENTS} elements); ${perCallDropped} trailing element(s) omitted. Call generate_wireframe_sketch again with mode="append" to add the remaining elements without overwriting.`;
  }

  const sceneJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'hidesign-agent-freeform',
    elements: combinedElements,
    appState,
    files,
  });

  return {
    sceneJson,
    addedCount,
    totalCount: combinedElements.length,
    semanticCount: countSemanticSketchElementsFromArray(combinedElements),
    truncatedCount,
    mode,
    ...(warning ? { warning } : {}),
  };
}

export const MODEL_NOT_CONFIGURED_MESSAGE =
  '尚未配置模型｜请点击右上角「模型配置」填写云端 API Key，或启用本机已登录的 Codex / Claude Code CLI。未配置期间仍可手绘草图、新建空白页、编辑源码与直改样式。';

export class ModelNotConfiguredError extends Error {
  readonly code = 'MODEL_NOT_CONFIGURED' as const;

  constructor(message = MODEL_NOT_CONFIGURED_MESSAGE) {
    super(message);
    this.name = 'ModelNotConfiguredError';
  }
}

export function shouldAutoResolveOpenCritiques(prompt: string): boolean {
  const p = (prompt || '').trim();
  if (!p) return false;
  // Never auto-resolve ALL if user explicitly targets only a subset (e.g. "只改第1条", "第一条")
  if (/(?:仅|只|第\s*[1-9一二三四五六七八九十]|前\s*[1-9一二三]).{0,6}(?:条|项|点|个)/.test(p)) {
    return false;
  }
  const hasAllScope = /(?:全部|所有|每一条|逐条|统统|都|all\b|every\b)/i.test(p);
  const hasCritiqueWord = /(?:审查|意见|建议|清单|评审|critique|review|findings)/i.test(p);
  const hasActionWord = /(?:采纳|修改|修复|解决|落实|优化|改掉|改完|改了|改好|应用|处理|fix|apply|address|resolve)/i.test(p);
  return hasAllScope && hasCritiqueWord && hasActionWord;
}

export function shouldAutoResolveOpenComments(prompt: string): boolean {
  const p = (prompt || '').trim();
  if (!p) return false;
  if (/(?:仅|只|第\s*[1-9一二三四五六七八九十]|前\s*[1-9一二三]).{0,6}(?:条|项|个)/.test(p)) {
    return false;
  }
  const hasAllScope = /(?:全部|所有|批量|统统|都|all\b|every\b)/i.test(p);
  const hasCommentWord = /(?:批注|图钉|评论|访客反馈|留言|comments?|pins?)/i.test(p);
  const hasActionWord = /(?:消化|修复|解决|修改|处理|落实|改掉|改完|改了|改好|fix|resolve|address|digest)/i.test(p);
  return hasAllScope && hasCommentWord && hasActionWord;
}

const ARCH_CONVERSION_MODIFIERS = '[\\u4e00-\\u9fa5a-z0-9\\s、，,·.`-]{0,18}';

export function shouldSyncMultiPageArchitecture(prompt: string): boolean {
  const p = (prompt || '').trim();
  if (!p) return false;
  return (
    new RegExp(
      `(?:切(?:换)?(?:为|成|到)|切换(?=\\s*多页)|改(?:为|成|到)|换(?:成|为)|转(?:为|成)|拆(?:分)?(?:为|成|出)?|扩(?:展)?(?:为|成)?|变(?:为|成))\\s*(?:多个${ARCH_CONVERSION_MODIFIERS}(?:\\.html|页面|独立页)|多页(?:面)?|多个页面|多屏|multi[- ]?page)`,
      'i'
    ).test(p) ||
    /(?:split|convert|switch|expand)\b[\s\S]{0,40}\b(?:multi[- ]?page|multiple\s+(?:pages|screens|html\s+files))/i.test(
      p
    )
  );
}

export function shouldSyncSinglePageArchitecture(prompt: string): boolean {
  const p = (prompt || '').trim();
  if (!p) return false;
  if (shouldSyncMultiPageArchitecture(p)) return false;
  return (
    new RegExp(
      `(?:切(?:换)?(?:回|为|成|到)|切换(?=\\s*(?:单页|单文件|单屏|spa\\b))|改(?:回|为|成|到)|换(?:回|成|为)|转(?:回|成|为)|合并(?:回|为|成|到|进)?|合(?:成|到|为|进)|整合(?:回|为|成|到|进)?|归并(?:回|为|成|到|进)?|收拢(?:回|为|成|到|进)?|精简(?:为|成|到)?|退回(?:到|为)?|恢复(?:为|成|到)?|变(?:回|成|为)|只(?:要|留|保留))\\s*(?:(?:单个?|一(?:个|张))${ARCH_CONVERSION_MODIFIERS}(?:spa\\b|\\.html|html\\s*(?:文件|页面)|页面)|单页(?:面)?|单文件|一页|一个页面|1\\s*个页面|单屏|spa\\b)`,
      'i'
    ).test(p) ||
    /(?:不要|取消|退出)多页(?:面)?/i.test(p) ||
    /(?:merge|consolidate|collapse|combine|switch(?:\s+back)?|convert|revert|go\s+back)\b[\s\S]{0,40}\b(?:single[- ]?(?:page|spa|file)|one[- ]?(?:page|html|file)|a\s+spa\b)/i.test(
      p
    )
  );
}

function isEditingOrInspectingExistingDesignSystemPrompt(prompt: string): boolean {
  const p = (prompt || '').trim();
  if (!p) return false;
  const zhEditActive =
    /(?:把|将|对|给).{0,8}(?:刚才|刚刚|刚|当前|现有|这套|这个|已选|选中|我选|前面|上面|原先|原来)?(?:新建|创建|生成|定制|添加|新增|自建|自定义|选中|已选)?(?:的)?(?:视觉|设计|品牌|配色)?(?:规范|系统|风格|方案).{0,18}(?:改(?:成|为|大|小|深|浅|亮|暗|冷|暖|圆|尖)|调(?:整|深|浅|亮|暗|冷|暖|大|小)|微调|修改|更新|优化|编辑|润色|精修|换(?:个|成)(?:主色|强调色|底色|背景色?|字体|圆角|边框))/.test(
      p
    ) ||
    /(?:修改|调整|微调|优化|编辑|更新|润色|精修).{0,8}(?:刚才|刚刚|刚|当前|现有|这套|这个|已选|选中|我选|自建|自定义)?(?:新建|创建|生成|定制|添加|新增|自建|自定义|选中|已选)?(?:的)?(?:视觉|设计|品牌|配色)?(?:规范|系统|风格|方案)/.test(
      p
    ) ||
    /(?:看看|查看|解释|说明|列出|检查).{0,6}(?:当前|现有|这套|这个|已选|选中|刚才(?:新建|创建|生成)的).{0,10}(?:设计规范|视觉规范|设计系统|视觉风格|配色|规范)/.test(
      p
    );
  const enEditActive =
    /\b(?:edit|update|tweak|modify|adjust|refine|inspect|show\s+me|explain)\b[\s\S]{0,20}\b(?:current|existing|active|this|the\s+(?:newly\s+)?created|custom)\b[\s\S]{0,16}\b(?:design\s+system|visual\s+(?:system|spec|style)|palette|theme)\b/i.test(
      p
    );
  return zhEditActive || enEditActive;
}

function isRejectingCurrentDesignSystemPrompt(prompt: string): boolean {
  const p = (prompt || '').trim();
  if (!p) return false;
  const zhReject =
    /(?:不要|别再?|不用|不想用|换掉|放弃|抛弃|去掉).{0,10}(?:\bclaude\b|暖白|羊皮纸|这套(?:设计|视觉)?(?:规范|风格|配色)?|当前(?:设计|视觉)?(?:规范|风格|配色)|默认(?:设计|视觉)?(?:规范|风格))/i.test(
      p
    );
  const enReject =
    /\b(?:don'?t|do\s+not|stop\s+using|avoid|switch\s+away\s+from|replace|ditch)\b[\s\S]{0,20}\b(?:claude|warm[- ]?white|parchment|current\s+(?:design\s+system|style|theme|palette))\b/i.test(
      p
    );
  return zhReject || enReject;
}

export function isIdeaDesignSystemExploreOrCreatePrompt(prompt: string): boolean {
  const p = (prompt || '').trim();
  if (!p) return false;
  if (isEditingOrInspectingExistingDesignSystemPrompt(p)) return false;
  if (isRejectingCurrentDesignSystemPrompt(p)) return true;

  const zhRecommend =
    /(?:推荐|建议|挑(?:选)?|选(?!的|中|好|择的)(?:择|一套|几个|几套|哪)?|匹配|适合|换(?:一套|一种|个|成什么|什么|成(?:深色|暗色|暗黑|浅色|亮色|冷色|暖色|极简|现代|科技|杂志|编辑|粗野))|重新选|有哪些|有什么|对比|给(?:我|出)?(?:几个|几套|一套)?|看看(?:有哪些|有什么|别的|其他|其它)?).{0,16}(?:设计规范|视觉规范|视觉风格|视觉方向|设计系统|界面风格|配色(?:方案)?|色彩(?:方案|搭配)|色系|色调|(?:深色|暗色|暗黑|浅色|亮色|冷色|暖色|配色|视觉)主题|主题风格|风格规范|风格)/.test(
      p
    ) ||
    /(?:设计规范|视觉规范|设计系统|视觉风格|视觉方向|配色(?:方案)?|(?:深色|暗色|暗黑|浅色|亮色|配色|视觉)主题).{0,10}(?:推荐|建议|怎么选|选哪|哪个好|哪套好|有什么|有哪些|对比)/.test(
      p
    );
  const enRecommend =
    /\b(?:recommend|suggest|pick|choose|compare|explore|try|switch\s+to|give\s+me|which|what)\b[\s\S]{0,28}\b(?:design\s+system|visual\s+(?:style|system|direction|theme)s?|color\s+palette|palette|theme)\b/i.test(
      p
    );
  const zhCreate =
    /(?:新建|新增|增加|创建|定制|生成|设计|做一套|加一套|添一套|来一套)(?!的).{0,16}(?:新的?|全新的?|自定义|品牌|专属|独立)?(?:视觉|界面|品牌|配色)?(?:设计规范|设计系统|视觉规范|视觉风格|界面风格|配色规范|配色方案|设计语言|(?:深色|暗色|暗黑|浅色|亮色|冷色|暖色|配色|视觉)主题)/.test(
      p
    ) ||
    /(?:新建|新增|增加|创建|定制|生成|设计|做|加|添|来)(?:一套|一个).{0,12}(?:规范|主题|风格)/.test(
      p
    );
  const enCreate =
    /\b(?:create|add|build|design|generate|make)\b[\s\S]{0,24}\b(?:(?:new|custom|brand[- ]new|fresh|dark|light|minimal|modern)\s+)?(?:design\s+system|visual\s+(?:system|spec|style|language)|color\s+palette|palette|theme)\b/i.test(
      p
    );
  const zhExtract =
    /(?:提炼|提取|解析|抓取|爬取|克隆|复刻|导入).{0,24}(?:设计规范|视觉规范|设计系统|视觉风格|配色|规范|风格)|(?:从|根据|参考).{0,8}(?:https?:\/\/|\S+\.(?:com|io|app|dev|ai|org|net|cn|co|design)\b)[\s\S]{0,24}(?:提炼|提取|生成|创建|做一套|解析|风格|规范)/i.test(
      p
    );
  const enExtract =
    /\b(?:extract|scrape|parse|clone|derive|import)\b[\s\S]{0,28}\b(?:design\s+system|visual\s+(?:system|spec|style|language)|tokens?|palette|theme)\b/i.test(
      p
    );
  return zhRecommend || enRecommend || zhCreate || enCreate || zhExtract || enExtract;
}

export interface IdeaDesignSystemAnchorPolicy {
  deferAnchor: boolean;
  deferReason?: 'unlocked-default' | 'exploring-or-creating';
}

/**
 * Decides whether Stage 1 (Idea) should omit full active `DESIGN.md` prose to prevent
 * the default `'claude'` placeholder (or a prior design system) from anchoring fresh
 * design system recommendations, direction cards, or brand-new custom design systems.
 */
export function resolveIdeaDesignSystemAnchorPolicy(opts: {
  designSystemSlug: string;
  designSystemLocked?: boolean;
  isCustom?: boolean;
  hasExplicitDesignSystemRef?: boolean;
  prompt: string;
}): IdeaDesignSystemAnchorPolicy {
  const p = (opts.prompt || '').trim();
  const slugLower = (opts.designSystemSlug || '').trim().toLowerCase();
  const isUnlockedDefaultClaude =
    !opts.isCustom && (slugLower === '' || slugLower === 'claude') && opts.designSystemLocked !== true;

  const excludesClaude =
    /(?:不要|别再?|不用|不想用|换掉|除了|替换|而非|而不是).{0,8}\bclaude\b|\bclaude\b.{0,6}(?:之外|以外)|\b(?:don'?t|do\s+not|avoid|except|other\s+than|instead\s+of|switch\s+away\s+from)\b[\s\S]{0,12}\bclaude\b/i.test(
      p
    );
  const rejectsCurrent = isRejectingCurrentDesignSystemPrompt(p);

  const explicitlyReferencesActiveAsBase =
    /(?:基于|参照|参考|沿用|保留|按(?:照)?).{0,8}(?:当前|现有|这套|原(?:有|来)?)(?:的)?(?:claude\s*|自建|自定义)?(?:设计规范|视觉规范|设计系统|规范|风格|配色)/i.test(
      p
    ) ||
    (!excludesClaude && /(?:基于|参照|参考|沿用|保留|按(?:照)?).{0,8}\bclaude\b/i.test(p)) ||
    /\b(?:based\s+on|derive\s+from|keep|using)\s+(?:the\s+)?(?:current|existing|active)\s+(?:design\s+system|visual\s+(?:system|style)|spec|palette)\b/i.test(
      p
    ) ||
    (!excludesClaude && /\b(?:based\s+on|derive\s+from|keep|using)\s+claude\b/i.test(p)) ||
    (Boolean(opts.hasExplicitDesignSystemRef) && !rejectsCurrent && !excludesClaude);

  const wantsExploreOrCreate =
    !explicitlyReferencesActiveAsBase && isIdeaDesignSystemExploreOrCreatePrompt(p);

  const explicitlyAsksForClaude =
    /\bclaude\b/i.test(p) && !excludesClaude && !wantsExploreOrCreate;

  if (isUnlockedDefaultClaude && !explicitlyAsksForClaude && !explicitlyReferencesActiveAsBase) {
    return { deferAnchor: true, deferReason: 'unlocked-default' };
  }
  if (wantsExploreOrCreate) {
    return { deferAnchor: true, deferReason: 'exploring-or-creating' };
  }
  return { deferAnchor: false };
}

export function getAllowedToolsForStage(
  stage: StageMode,
  opts?: { includeResourceTools?: boolean }
): string[] {
  const extra = opts?.includeResourceTools ? [...CROSS_STAGE_RESOURCE_TOOLS] : [];
  if (stage === 'idea') {
    return [
      'update_product_graph',
      'create_design_system',
      'update_design_system',
      'run_design_review',
      'resolve_critiques',
      'emit_genui_decision',
      'propose_stage_action',
      ...extra,
    ];
  }
  if (stage === 'sketch') {
    return [
      'generate_wireframe_sketch',
      'patch_sketch_elements',
      'run_design_review',
      'resolve_critiques',
      'emit_genui_decision',
      'propose_stage_action',
      ...extra,
    ];
  }
  return [
    'read_html',
    'write_html',
    'patch_html',
    'delete_html',
    'rename_screen',
    'reorder_screens',
    'set_prototype_architecture',
    'run_design_review',
    'resolve_critiques',
    'resolve_comments',
    'emit_genui_decision',
    'propose_stage_action',
    ...extra,
  ];
}

export interface PrototypeHtmlAuditResult {
  syntaxError?: string;
  warnings: string[];
  antiSlopFindings: AntiSlopFinding[];
  glossaryViolationCount?: number;
  sanitizedHtml: string;
}

const AUDIT_REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof',
  'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do',
]);
const AUDIT_CONTROL_PAREN_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'with']);

function canAuditStartRegex(prevToken: string): boolean {
  if (!prevToken) return true;
  if (prevToken === '}') return true;
  if (AUDIT_REGEX_PRECEDING_KEYWORDS.has(prevToken)) return true;
  if (
    prevToken === ')' ||
    prevToken === '})' ||
    prevToken === ']' ||
    prevToken === '++' ||
    prevToken === '--'
  ) {
    return false;
  }
  return /[({[;:?,=!&|^~+\-*%<>]/.test(prevToken[prevToken.length - 1]);
}

function canAuditEndExpression(tok: string): boolean {
  if (!tok) return false;
  if (
    tok === ')' ||
    tok === '})' ||
    tok === ']' ||
    tok === '}' ||
    tok === '"' ||
    tok === '`' ||
    tok === '/re/' ||
    tok === '++' ||
    tok === '--'
  ) {
    return true;
  }
  if (/^[0-9]/.test(tok)) return true;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tok)) {
    return (
      !AUDIT_REGEX_PRECEDING_KEYWORDS.has(tok) &&
      tok !== 'function' &&
      tok !== 'class' &&
      tok !== 'var' &&
      tok !== 'let' &&
      tok !== 'const'
    );
  }
  return false;
}

function skipAuditTemplateLiteral(code: string, startAfterBacktick: number): number {
  const n = code.length;
  let j = startAfterBacktick;
  while (j < n) {
    const ch = code[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '`') return j + 1;
    if (ch === '$' && code[j + 1] === '{') {
      const closeBrace = findAuditMatchingDelimiter(code, j + 1, '{', '}');
      if (closeBrace < 0) return n;
      j = closeBrace + 1;
      continue;
    }
    j += 1;
  }
  return n;
}

function findAuditMatchingDelimiter(
  code: string,
  openIdx: number,
  openCh: '(' | '[' | '{',
  closeCh: ')' | ']' | '}'
): number {
  const n = code.length;
  let depth = 1;
  let j = openIdx + 1;
  let prevTok: string = openCh;
  while (j < n) {
    const c = code[j];
    if (/\s/.test(c)) {
      j += 1;
      continue;
    }
    if (c === '/' && code[j + 1] === '/') {
      j += 2;
      while (j < n && code[j] !== '\n' && code[j] !== '\r') j += 1;
      continue;
    }
    if (c === '/' && code[j + 1] === '*') {
      j += 2;
      while (j < n && !(code[j] === '*' && code[j + 1] === '/')) j += 1;
      if (j < n) j += 2;
      continue;
    }
    if (c === '/' && canAuditStartRegex(prevTok)) {
      j += 1;
      let inClass = false;
      while (j < n) {
        const rc = code[j];
        if (rc === '\\') {
          j += 2;
          continue;
        }
        if (rc === '\n' || rc === '\r') break;
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          j += 1;
          while (j < n && /[A-Za-z]/.test(code[j])) j += 1;
          break;
        }
        j += 1;
      }
      prevTok = '/re/';
      continue;
    }
    if (c === "'" || c === '"') {
      const q = c;
      j += 1;
      while (j < n) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === q) {
          j += 1;
          break;
        }
        j += 1;
      }
      prevTok = '"';
      continue;
    }
    if (c === '`') {
      j = skipAuditTemplateLiteral(code, j + 1);
      prevTok = '`';
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const s = j;
      j += 1;
      while (j < n && /[A-Za-z0-9_$]/.test(code[j])) j += 1;
      prevTok = code.slice(s, j);
      continue;
    }
    if (c === openCh) depth += 1;
    else if (c === closeCh) {
      depth -= 1;
      if (depth === 0) return j;
    }
    prevTok = c;
    j += 1;
  }
  return -1;
}

const FORBIDDEN_LOCATION_TAIL_RE =
  /^\s*(?:=(?![=>])|(?:\.|\?\.)\s*(?:href|pathname|search)\s*=(?![=>])|(?:\.|\?\.)\s*(?:assign|replace|reload)\s*(?:\?\.\s*)?\()/;

function hasForbiddenTopLevelLocationNavigation(code: string): boolean {
  if (!/\blocation\b/.test(code)) return false;
  const n = code.length;
  let i = 0;
  let prevToken = '';
  let prevPrevToken = '';
  let sawNewline = false;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let pendingClassBrace = false;
  let pendingBodyShadowLocation = false;
  const tplBraceStack: number[] = [];
  const braceKindStack: Array<'block' | 'object' | 'class' | 'tpl'> = [];
  const funcBraceDepthStack: number[] = [0];
  const paramStack: Array<{
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    inDefaultInit: boolean;
  }> = [];
  const patternStack: Array<{
    kind: 'object' | 'array';
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    inDefaultInit: boolean;
    afterColon: boolean;
  }> = [];
  const classStack: Array<{
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    inFieldInit: boolean;
  }> = [];
  const shadowedLocationBraceDepths: number[] = [];
  const conciseArrowShadowFloors: Array<{
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    sawBodyToken: boolean;
  }> = [];
  const declStack: Array<{
    kind: 'var' | 'let' | 'const';
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    inInit: boolean;
    sawBindingIdent: boolean;
  }> = [];

  const setPrev = (tok: string): void => {
    prevPrevToken = prevToken;
    prevToken = tok;
    sawNewline = false;
    if (tok !== '=>' && conciseArrowShadowFloors.length > 0) {
      conciseArrowShadowFloors[conciseArrowShadowFloors.length - 1].sawBodyToken = true;
    }
  };

  const popExpiredConciseArrows = (onTerm?: string): void => {
    while (conciseArrowShadowFloors.length > 0) {
      const top = conciseArrowShadowFloors[conciseArrowShadowFloors.length - 1];
      const below =
        braceDepth < top.braceDepth ||
        parenDepth < top.parenDepth ||
        bracketDepth < top.bracketDepth;
      const atTerm =
        braceDepth === top.braceDepth &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth &&
        (onTerm === ',' || onTerm === ';');
      if (below || atTerm) conciseArrowShadowFloors.pop();
      else break;
    }
  };

  const applyAsiIfEnded = (nextIdent?: string): void => {
    if (!sawNewline) return;
    if (nextIdent === 'in' || nextIdent === 'of' || nextIdent === 'instanceof') return;
    if (canAuditEndExpression(prevToken)) {
      while (conciseArrowShadowFloors.length > 0) {
        const topArrow = conciseArrowShadowFloors[conciseArrowShadowFloors.length - 1];
        if (
          topArrow.sawBodyToken &&
          braceDepth === topArrow.braceDepth &&
          parenDepth === topArrow.parenDepth &&
          bracketDepth === topArrow.bracketDepth
        ) {
          conciseArrowShadowFloors.pop();
        } else {
          break;
        }
      }
      const topClass = classStack[classStack.length - 1];
      if (
        topClass &&
        topClass.inFieldInit &&
        braceDepth === topClass.braceDepth &&
        parenDepth === topClass.parenDepth &&
        bracketDepth === topClass.bracketDepth
      ) {
        topClass.inFieldInit = false;
      }
    }
    const topDeclBefore = declStack[declStack.length - 1];
    if (
      topDeclBefore &&
      braceDepth === topDeclBefore.braceDepth &&
      parenDepth === topDeclBefore.parenDepth &&
      bracketDepth === topDeclBefore.bracketDepth &&
      ((topDeclBefore.inInit && canAuditEndExpression(prevToken)) ||
        (!topDeclBefore.inInit &&
          topDeclBefore.sawBindingIdent &&
          prevToken !== ',' &&
          prevToken !== '{' &&
          prevToken !== '[' &&
          prevToken !== ':'))
    ) {
      declStack.pop();
    }
  };

  const isAtDirectBindingOrTargetSlot = (): boolean => {
    const topPattern = patternStack[patternStack.length - 1];
    if (
      topPattern &&
      braceDepth === topPattern.braceDepth &&
      parenDepth === topPattern.parenDepth &&
      bracketDepth === topPattern.bracketDepth
    ) {
      if (topPattern.inDefaultInit) return false;
      return topPattern.kind === 'array' || topPattern.afterColon;
    }
    const topParam = paramStack[paramStack.length - 1];
    if (
      topParam &&
      braceDepth === topParam.braceDepth &&
      parenDepth === topParam.parenDepth &&
      bracketDepth === topParam.bracketDepth
    ) {
      return !topParam.inDefaultInit;
    }
    const topDecl = declStack[declStack.length - 1];
    if (
      topDecl &&
      !topDecl.inInit &&
      braceDepth === topDecl.braceDepth &&
      parenDepth === topDecl.parenDepth &&
      bracketDepth === topDecl.bracketDepth
    ) {
      return true;
    }
    return false;
  };

  const isInsideActiveBindingScope = (): {
    inDeclaratorTarget: boolean;
    inParamTarget: boolean;
    inDestructuringTarget: boolean;
  } => {
    const topPattern = patternStack[patternStack.length - 1];
    const atPatternTarget = Boolean(
      topPattern &&
        !topPattern.inDefaultInit &&
        braceDepth === topPattern.braceDepth &&
        parenDepth === topPattern.parenDepth &&
        bracketDepth === topPattern.bracketDepth
    );
    const topParam = paramStack[paramStack.length - 1];
    const atTopParamTarget = Boolean(
      topParam &&
        !topParam.inDefaultInit &&
        braceDepth === topParam.braceDepth &&
        parenDepth === topParam.parenDepth &&
        bracketDepth === topParam.bracketDepth
    );
    const withinOpenParam = Boolean(
      topParam &&
        !topParam.inDefaultInit &&
        parenDepth === topParam.parenDepth &&
        braceDepth >= topParam.braceDepth &&
        bracketDepth >= topParam.bracketDepth
    );
    const topDecl = declStack[declStack.length - 1];
    const atTopDeclTarget = Boolean(
      topDecl &&
        !topDecl.inInit &&
        braceDepth === topDecl.braceDepth &&
        parenDepth === topDecl.parenDepth &&
        bracketDepth === topDecl.bracketDepth
    );
    const withinOpenDecl = Boolean(
      topDecl &&
        !topDecl.inInit &&
        parenDepth === topDecl.parenDepth &&
        braceDepth >= topDecl.braceDepth &&
        bracketDepth >= topDecl.bracketDepth
    );
    return {
      inDeclaratorTarget: atTopDeclTarget || (withinOpenDecl && atPatternTarget),
      inParamTarget: atTopParamTarget || (withinOpenParam && atPatternTarget),
      inDestructuringTarget: atPatternTarget,
    };
  };

  const consumeTplSegment = (): void => {
    while (i < n) {
      const ch = code[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '$' && code[i + 1] === '{') {
        i += 2;
        braceDepth += 1;
        tplBraceStack.push(braceDepth);
        braceKindStack.push('tpl');
        setPrev('${');
        return;
      }
      i += 1;
      if (ch === '`') {
        setPrev('`');
        return;
      }
    }
  };

  while (i < n) {
    const ch = code[i];
    if (/\s/.test(ch)) {
      while (i < n && /\s/.test(code[i])) {
        if (code[i] === '\n' || code[i] === '\r') sawNewline = true;
        i += 1;
      }
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < n && code[i] !== '\n' && code[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n' || code[i] === '\r') sawNewline = true;
        i += 1;
      }
      if (i < n) i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < n) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      setPrev('"');
      continue;
    }
    if (ch === '`') {
      i += 1;
      consumeTplSegment();
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      const closeIdx = findAuditMatchingDelimiter(code, i, '(', ')');
      const afterClose = closeIdx >= 0 ? code.slice(closeIdx + 1) : '';
      const parentKind = braceKindStack[braceKindStack.length - 1];
      const isFuncOrCatch =
        prevToken === 'function' ||
        prevToken === 'catch' ||
        (prevPrevToken === 'function' && (prevToken === '*' || /^[A-Za-z_$]/.test(prevToken))) ||
        (Boolean(prevToken) &&
          /^[A-Za-z_$]/.test(prevToken) &&
          !AUDIT_CONTROL_PAREN_KEYWORDS.has(prevToken) &&
          (parentKind === 'object' || parentKind === 'class') &&
          /^\s*\{/.test(afterClose));
      if (isFuncOrCatch || /^\s*=>/.test(afterClose)) {
        paramStack.push({
          braceDepth,
          parenDepth,
          bracketDepth,
          inDefaultInit: false,
        });
      }
      i += 1;
      setPrev('(');
      continue;
    }
    if (ch === ')') {
      while (paramStack.length > 0 && paramStack[paramStack.length - 1].parenDepth >= parenDepth) {
        paramStack.pop();
      }
      while (patternStack.length > 0 && patternStack[patternStack.length - 1].parenDepth >= parenDepth) {
        patternStack.pop();
      }
      while (declStack.length > 0 && declStack[declStack.length - 1].parenDepth >= parenDepth) {
        declStack.pop();
      }
      if (parenDepth > 0) parenDepth -= 1;
      popExpiredConciseArrows();
      i += 1;
      setPrev(')');
      continue;
    }
    if (ch === '[') {
      const topClass = classStack[classStack.length - 1];
      if (
        sawNewline &&
        topClass &&
        topClass.inFieldInit &&
        braceDepth === topClass.braceDepth &&
        parenDepth === topClass.parenDepth &&
        bracketDepth === topClass.bracketDepth &&
        canAuditEndExpression(prevToken)
      ) {
        topClass.inFieldInit = false;
      }
      let isArrayPattern = isAtDirectBindingOrTargetSlot();
      if (!isArrayPattern && !canAuditEndExpression(prevToken)) {
        const closeIdx = findAuditMatchingDelimiter(code, i, '[', ']');
        if (closeIdx >= 0) {
          const afterBracket = code.slice(closeIdx + 1);
          if (
            /^\s*=(?![=>])/.test(afterBracket) ||
            (parenDepth > 0 && /^\s*(?:in|of)\b/.test(afterBracket))
          ) {
            isArrayPattern = true;
          }
        }
      }
      bracketDepth += 1;
      if (isArrayPattern) {
        patternStack.push({
          kind: 'array',
          braceDepth,
          parenDepth,
          bracketDepth,
          inDefaultInit: false,
          afterColon: false,
        });
      }
      i += 1;
      setPrev('[');
      continue;
    }
    if (ch === ']') {
      while (
        patternStack.length > 0 &&
        patternStack[patternStack.length - 1].kind === 'array' &&
        patternStack[patternStack.length - 1].bracketDepth >= bracketDepth
      ) {
        patternStack.pop();
      }
      if (bracketDepth > 0) bracketDepth -= 1;
      popExpiredConciseArrows();
      i += 1;
      setPrev(']');
      continue;
    }
    if (ch === '{') {
      applyAsiIfEnded();
      const parentKind = braceKindStack[braceKindStack.length - 1];
      let nextKind: 'block' | 'object' | 'class' = 'object';
      if (pendingClassBrace) {
        nextKind = 'class';
        pendingClassBrace = false;
      } else if (
        prevToken === '' ||
        prevToken === ';' ||
        prevToken === ')' ||
        prevToken === '=>' ||
        prevToken === 'else' ||
        prevToken === 'do' ||
        prevToken === 'try' ||
        prevToken === 'finally' ||
        ((prevToken === '{' || prevToken === '}' || prevToken === ':') && parentKind !== 'object')
      ) {
        nextKind = 'block';
      }
      let isObjectPattern = false;
      if (nextKind === 'object') {
        isObjectPattern = isAtDirectBindingOrTargetSlot();
        if (!isObjectPattern) {
          const closeIdx = findAuditMatchingDelimiter(code, i, '{', '}');
          if (closeIdx >= 0) {
            const afterBrace = code.slice(closeIdx + 1);
            if (
              /^\s*=(?![=>])/.test(afterBrace) ||
              (parenDepth > 0 && /^\s*(?:in|of)\b/.test(afterBrace))
            ) {
              isObjectPattern = true;
            }
          }
        }
      }
      braceDepth += 1;
      braceKindStack.push(nextKind);
      if (nextKind === 'class') {
        classStack.push({
          braceDepth,
          parenDepth,
          bracketDepth,
          inFieldInit: false,
        });
      } else if (isObjectPattern) {
        patternStack.push({
          kind: 'object',
          braceDepth,
          parenDepth,
          bracketDepth,
          inDefaultInit: false,
          afterColon: false,
        });
      }
      if (nextKind === 'block' && (prevToken === ')' || prevToken === '=>')) {
        funcBraceDepthStack.push(braceDepth);
      }
      if (pendingBodyShadowLocation && nextKind === 'block') {
        shadowedLocationBraceDepths.push(braceDepth);
        pendingBodyShadowLocation = false;
      }
      i += 1;
      setPrev('{');
      continue;
    }
    if (ch === '}') {
      if (tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === braceDepth) {
        tplBraceStack.pop();
        braceKindStack.pop();
        while (patternStack.length > 0 && patternStack[patternStack.length - 1].braceDepth >= braceDepth) {
          patternStack.pop();
        }
        while (classStack.length > 0 && classStack[classStack.length - 1].braceDepth >= braceDepth) {
          classStack.pop();
        }
        while (declStack.length > 0 && declStack[declStack.length - 1].braceDepth >= braceDepth) {
          declStack.pop();
        }
        while (
          shadowedLocationBraceDepths.length > 0 &&
          shadowedLocationBraceDepths[shadowedLocationBraceDepths.length - 1] >= braceDepth
        ) {
          shadowedLocationBraceDepths.pop();
        }
        braceDepth -= 1;
        popExpiredConciseArrows();
        i += 1;
        consumeTplSegment();
        continue;
      }
      const closedKind = braceKindStack.pop();
      while (patternStack.length > 0 && patternStack[patternStack.length - 1].braceDepth >= braceDepth) {
        patternStack.pop();
      }
      while (classStack.length > 0 && classStack[classStack.length - 1].braceDepth >= braceDepth) {
        classStack.pop();
      }
      while (declStack.length > 0 && declStack[declStack.length - 1].braceDepth >= braceDepth) {
        declStack.pop();
      }
      while (
        shadowedLocationBraceDepths.length > 0 &&
        shadowedLocationBraceDepths[shadowedLocationBraceDepths.length - 1] >= braceDepth
      ) {
        shadowedLocationBraceDepths.pop();
      }
      if (
        funcBraceDepthStack.length > 1 &&
        funcBraceDepthStack[funcBraceDepthStack.length - 1] === braceDepth
      ) {
        funcBraceDepthStack.pop();
      }
      if (braceDepth > 0) braceDepth -= 1;
      popExpiredConciseArrows();
      i += 1;
      setPrev(closedKind === 'object' ? '})' : '}');
      continue;
    }
    if (ch === '/' && canAuditStartRegex(prevToken)) {
      i += 1;
      let inClass = false;
      while (i < n) {
        const rc = code[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '\n' || rc === '\r') break;
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          i += 1;
          while (i < n && /[A-Za-z]/.test(code[i])) i += 1;
          break;
        }
        i += 1;
      }
      setPrev('/re/');
      continue;
    }
    if (/^[0-9]/.test(ch)) {
      i += 1;
      while (i < n && /[0-9a-fA-FxXoObBeE._n]/.test(code[i])) i += 1;
      setPrev('0');
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(code[i])) i += 1;
      const ident = code.slice(start, i);
      const rest = code.slice(i);

      applyAsiIfEnded(ident);

      if (prevToken !== '.' && prevToken !== '?.') {
        if (ident === 'class') {
          pendingClassBrace = true;
        } else if (ident === 'var' || ident === 'let' || ident === 'const') {
          declStack.push({
            kind: ident,
            braceDepth,
            parenDepth,
            bracketDepth,
            inInit: false,
            sawBindingIdent: false,
          });
          setPrev(ident);
          continue;
        } else if (
          (ident === 'in' || ident === 'of') &&
          declStack.length > 0 &&
          declStack[declStack.length - 1].braceDepth === braceDepth &&
          declStack[declStack.length - 1].parenDepth === parenDepth
        ) {
          declStack[declStack.length - 1].inInit = true;
          setPrev(ident);
          continue;
        }
      }

      const activeDecl = declStack[declStack.length - 1];
      if (
        activeDecl &&
        !activeDecl.inInit &&
        braceDepth === activeDecl.braceDepth &&
        parenDepth === activeDecl.parenDepth &&
        bracketDepth === activeDecl.bracketDepth
      ) {
        activeDecl.sawBindingIdent = true;
      }

      const bindingState = isInsideActiveBindingScope();
      const topPatternNow = patternStack[patternStack.length - 1];
      const isObjectPropertyKey =
        braceKindStack[braceKindStack.length - 1] === 'object' &&
        (!topPatternNow || (!topPatternNow.inDefaultInit && !topPatternNow.afterColon)) &&
        /^\s*:/.test(rest);
      const topClassNow = classStack[classStack.length - 1];
      const isClassFieldMemberName = Boolean(
        topClassNow &&
          !topClassNow.inFieldInit &&
          braceDepth === topClassNow.braceDepth &&
          parenDepth === topClassNow.parenDepth &&
          bracketDepth === topClassNow.bracketDepth
      );
      const isSingleArrowParam = prevToken !== '.' && prevToken !== '?.' && /^\s*=>/.test(rest);

      if (ident === 'location' && prevToken !== '.' && prevToken !== '?.') {
        if (prevToken === 'function' || prevToken === 'class') {
          shadowedLocationBraceDepths.push(braceDepth);
          setPrev(ident);
          continue;
        }
        if (bindingState.inDeclaratorTarget && !isObjectPropertyKey) {
          const targetScope =
            activeDecl?.kind === 'var'
              ? funcBraceDepthStack[funcBraceDepthStack.length - 1] ?? 0
              : activeDecl?.braceDepth ?? braceDepth;
          shadowedLocationBraceDepths.push(targetScope);
          setPrev(ident);
          continue;
        }
        if ((bindingState.inParamTarget && !isObjectPropertyKey) || isSingleArrowParam) {
          pendingBodyShadowLocation = true;
          setPrev(ident);
          continue;
        }
      }

      if (
        (ident === 'window' ||
          ident === 'self' ||
          ident === 'globalThis' ||
          ident === 'document' ||
          ident === 'top' ||
          ident === 'parent') &&
        prevToken !== '.' &&
        prevToken !== '?.' &&
        !bindingState.inDeclaratorTarget &&
        !bindingState.inParamTarget &&
        !bindingState.inDestructuringTarget &&
        !isObjectPropertyKey &&
        !isClassFieldMemberName
      ) {
        const wm = rest.match(
          /^((?:\s*(?:\.|\?\.)\s*(?:window|self|globalThis|document|top|parent))*\s*(?:\.|\?\.)\s*location)\b(?![A-Za-z0-9_$])/
        );
        if (wm) {
          const afterLoc = rest.slice(wm[1].length);
          if (FORBIDDEN_LOCATION_TAIL_RE.test(afterLoc)) {
            return true;
          }
          i += wm[1].length;
          setPrev('ident');
          continue;
        }
      }

      const inNonAssignmentPattern =
        bindingState.inDeclaratorTarget ||
        bindingState.inParamTarget ||
        bindingState.inDestructuringTarget ||
        isObjectPropertyKey ||
        isClassFieldMemberName;
      const isShadowed =
        shadowedLocationBraceDepths.length > 0 || conciseArrowShadowFloors.length > 0;

      if (
        ident === 'location' &&
        prevToken !== '.' &&
        prevToken !== '?.' &&
        prevToken !== 'function' &&
        prevToken !== 'var' &&
        prevToken !== 'let' &&
        prevToken !== 'const' &&
        prevToken !== 'class' &&
        !inNonAssignmentPattern &&
        !isShadowed &&
        FORBIDDEN_LOCATION_TAIL_RE.test(rest)
      ) {
        return true;
      }

      setPrev(ident);
      continue;
    }
    if (ch === '=' && code[i + 1] === '>') {
      if (pendingBodyShadowLocation && !/^\s*\{/.test(code.slice(i + 2))) {
        conciseArrowShadowFloors.push({
          braceDepth,
          parenDepth,
          bracketDepth,
          sawBodyToken: false,
        });
        pendingBodyShadowLocation = false;
      }
      i += 2;
      setPrev('=>');
      continue;
    }
    if (
      (ch === '?' && code[i + 1] === '.') ||
      (ch === '+' && code[i + 1] === '+') ||
      (ch === '-' && code[i + 1] === '-') ||
      (ch === '=' && code[i + 1] === '=') ||
      (ch === '!' && code[i + 1] === '=')
    ) {
      const len = (ch === '=' || ch === '!') && code[i + 2] === '=' ? 3 : 2;
      const tok = code.slice(i, i + len);
      i += len;
      setPrev(tok);
      continue;
    }
    if (ch === ':') {
      const topPattern = patternStack[patternStack.length - 1];
      if (
        topPattern &&
        topPattern.kind === 'object' &&
        !topPattern.inDefaultInit &&
        !topPattern.afterColon &&
        braceDepth === topPattern.braceDepth &&
        parenDepth === topPattern.parenDepth &&
        bracketDepth === topPattern.bracketDepth
      ) {
        topPattern.afterColon = true;
      }
      i += 1;
      setPrev(':');
      continue;
    }
    if (ch === '=') {
      const topPattern = patternStack[patternStack.length - 1];
      const topParam = paramStack[paramStack.length - 1];
      const topDecl = declStack[declStack.length - 1];
      const topClass = classStack[classStack.length - 1];
      if (
        topPattern &&
        !topPattern.inDefaultInit &&
        braceDepth === topPattern.braceDepth &&
        parenDepth === topPattern.parenDepth &&
        bracketDepth === topPattern.bracketDepth
      ) {
        topPattern.inDefaultInit = true;
      } else if (
        topParam &&
        !topParam.inDefaultInit &&
        braceDepth === topParam.braceDepth &&
        parenDepth === topParam.parenDepth &&
        bracketDepth === topParam.bracketDepth
      ) {
        topParam.inDefaultInit = true;
      } else if (
        topDecl &&
        !topDecl.inInit &&
        braceDepth === topDecl.braceDepth &&
        parenDepth === topDecl.parenDepth &&
        bracketDepth === topDecl.bracketDepth
      ) {
        topDecl.inInit = true;
      } else if (
        topClass &&
        !topClass.inFieldInit &&
        braceDepth === topClass.braceDepth &&
        parenDepth === topClass.parenDepth &&
        bracketDepth === topClass.bracketDepth
      ) {
        topClass.inFieldInit = true;
      }
      i += 1;
      setPrev('=');
      continue;
    }
    if (ch === ',') {
      popExpiredConciseArrows(',');
      const topPattern = patternStack[patternStack.length - 1];
      const topParam = paramStack[paramStack.length - 1];
      const topDecl = declStack[declStack.length - 1];
      if (
        topPattern &&
        braceDepth === topPattern.braceDepth &&
        parenDepth === topPattern.parenDepth &&
        bracketDepth === topPattern.bracketDepth
      ) {
        topPattern.inDefaultInit = false;
        topPattern.afterColon = false;
      } else if (
        topParam &&
        braceDepth === topParam.braceDepth &&
        parenDepth === topParam.parenDepth &&
        bracketDepth === topParam.bracketDepth
      ) {
        topParam.inDefaultInit = false;
      } else if (
        topDecl &&
        braceDepth === topDecl.braceDepth &&
        parenDepth === topDecl.parenDepth &&
        bracketDepth === topDecl.bracketDepth
      ) {
        topDecl.inInit = false;
        topDecl.sawBindingIdent = false;
      }
      i += 1;
      setPrev(',');
      continue;
    }
    if (ch === ';') {
      popExpiredConciseArrows(';');
      const topClass = classStack[classStack.length - 1];
      if (
        topClass &&
        braceDepth === topClass.braceDepth &&
        parenDepth === topClass.parenDepth &&
        bracketDepth === topClass.bracketDepth
      ) {
        topClass.inFieldInit = false;
      }
      while (
        declStack.length > 0 &&
        declStack[declStack.length - 1].braceDepth === braceDepth &&
        declStack[declStack.length - 1].parenDepth === parenDepth &&
        declStack[declStack.length - 1].bracketDepth === bracketDepth
      ) {
        declStack.pop();
      }
      i += 1;
      setPrev(';');
      continue;
    }
    setPrev(ch);
    i += 1;
  }

  return false;
}

function decodeAuditAttrEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&#([0-9]{1,7});?/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&amp;/gi, '&');
}

const AUDIT_ATTR_SCAN_RE =
  /(\s*)([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;

const AUDIT_ALLOWED_FONT_STYLE_ORIGINS = new Set([
  'https://fonts.googleapis.com',
  'https://fonts.bunny.net',
  'https://use.typekit.net',
  'https://fonts.font.im',
]);

const AUDIT_ALLOWED_FONT_BINARY_ORIGINS = new Set([
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
  'https://fonts.bunny.net',
  'https://use.typekit.net',
  'https://p.typekit.net',
  'https://fonts.font.im',
  'https://fonts.gstatic.font.im',
]);

function hoistTopLevelCssImports(cssText: string): string {
  if (!cssText || !/@import\b/i.test(cssText)) return cssText;
  const len = cssText.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let sawNonImportRule = false;
  let prologueEnd = 0;
  let hasMisplaced = false;
  const imports: Array<{ start: number; end: number; text: string }> = [];

  const skipQuoted = (pos: number): number => {
    const q = cssText[pos];
    let k = pos + 1;
    while (k < len) {
      if (cssText[k] === '\\') {
        k += 2;
        continue;
      }
      if (cssText[k] === q) return k + 1;
      k += 1;
    }
    return len;
  };

  while (i < len) {
    const ch = cssText[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1;
      continue;
    }
    if (ch === '/' && cssText[i + 1] === '*') {
      const ce = cssText.indexOf('*/', i + 2);
      i = ce === -1 ? len : ce + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipQuoted(i);
      continue;
    }
    if (ch === '{') {
      if (braceDepth === 0 && parenDepth === 0) sawNonImportRule = true;
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0) {
      if (ch === '@') {
        const head = cssText.slice(i, i + 16);
        if (/^@(?:charset|layer)\b/i.test(head)) {
          let p = i + 1;
          let pp = 0;
          let hitBrace = false;
          while (p < len) {
            const c = cssText[p];
            if (c === '/' && cssText[p + 1] === '*') {
              const ce = cssText.indexOf('*/', p + 2);
              p = ce === -1 ? len : ce + 2;
              continue;
            }
            if (c === '"' || c === "'") {
              p = skipQuoted(p);
              continue;
            }
            if (c === '(') pp += 1;
            else if (c === ')') pp = Math.max(0, pp - 1);
            else if (c === '{' && pp === 0) {
              hitBrace = true;
              break;
            } else if (c === ';' && pp === 0) {
              p += 1;
              break;
            }
            p += 1;
          }
          if (!hitBrace) {
            if (!sawNonImportRule) prologueEnd = p;
            i = p;
            continue;
          }
        }
        if (/^@import(?:\s|["'(])/i.test(head)) {
          let p = i + 7;
          let pp = 0;
          let ok = false;
          while (p < len) {
            const c = cssText[p];
            if (c === '/' && cssText[p + 1] === '*') {
              const ce = cssText.indexOf('*/', p + 2);
              p = ce === -1 ? len : ce + 2;
              continue;
            }
            if (c === '"' || c === "'") {
              p = skipQuoted(p);
              continue;
            }
            if (c === '(') pp += 1;
            else if (c === ')') pp = Math.max(0, pp - 1);
            else if (c === '{' && pp === 0) break;
            else if (c === ';' && pp === 0) {
              p += 1;
              ok = true;
              break;
            }
            p += 1;
          }
          if (ok) {
            imports.push({ start: i, end: p, text: cssText.slice(i, p).trim() });
            if (sawNonImportRule) hasMisplaced = true;
            else prologueEnd = p;
            i = p;
            continue;
          }
        }
      }
      sawNonImportRule = true;
    }
    i += 1;
  }

  if (!hasMisplaced) return cssText;
  const misplaced = imports.filter((r) => r.start >= prologueEnd);
  if (misplaced.length === 0) return cssText;

  let stripped = '';
  let cursor = 0;
  for (const r of misplaced) {
    stripped += cssText.slice(cursor, r.start);
    cursor = r.end;
    if (cssText[cursor] === '\r' && cssText[cursor + 1] === '\n') cursor += 2;
    else if (cssText[cursor] === '\n') cursor += 1;
  }
  stripped += cssText.slice(cursor);

  const hoisted = misplaced.map((r) => r.text).join('\n');
  const before = stripped.slice(0, prologueEnd);
  const after = stripped.slice(prologueEnd);
  const sepBefore = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
  const sepAfter = after.startsWith('\n') || after.startsWith('\r') ? '' : '\n';
  return `${before}${sepBefore}${hoisted}${sepAfter}${after}`;
}

function normalizeAuditStyleImportsInHtml(rawHtml: string): string {
  if (!rawHtml || !/@import\b/i.test(rawHtml)) return rawHtml;
  const rawBlockRe =
    /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<textarea\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/textarea\s*>|$)|<title\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/title\s*>|$)/gi;
  let lastIdx = 0;
  let out = '';
  let changed = false;
  let m: RegExpExecArray | null;
  while ((m = rawBlockRe.exec(rawHtml)) !== null) {
    if (m.index > lastIdx) out += rawHtml.slice(lastIdx, m.index);
    const seg = m[0];
    if (/^<style\b/i.test(seg) && /@import\b/i.test(seg)) {
      const sm = seg.match(/^(<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)(<\/style\s*>)$/i);
      if (sm) {
        const hoisted = hoistTopLevelCssImports(sm[2]);
        if (hoisted !== sm[2]) {
          changed = true;
          out += `${sm[1]}${hoisted}${sm[3]}`;
        } else {
          out += seg;
        }
      } else {
        out += seg;
      }
    } else {
      out += seg;
    }
    lastIdx = m.index + seg.length;
    if (seg.length === 0) rawBlockRe.lastIndex += 1;
  }
  if (lastIdx < rawHtml.length) out += rawHtml.slice(lastIdx);
  return changed ? out : rawHtml;
}

function parseExternalHttpOrigin(rawUrl: string): string | null {
  const cleaned = decodeAuditAttrEntities(rawUrl || '').trim();
  if (!cleaned) return null;
  const normalized = cleaned.startsWith('//') ? `https:${cleaned}` : cleaned;
  if (!/^https?:\/\//i.test(normalized)) return null;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function collectSandboxBlockedAssetWarnings(
  html: string,
  allowExternalAssets: boolean
): string[] {
  const warnings: string[] = [];
  const withoutCommentsAndScripts = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>[\s\S]*?(?:<\/script\s*>|$)/gi, (_full, attrs: string) => {
      return `<script${attrs || ''}></script>`;
    });

  // 1. Always warn on unresolved virtual brand-asset:// URIs (e.g. hallucinated ID)
  const unresolvedBrandMatch = withoutCommentsAndScripts.match(/brand-asset:\/\/[a-zA-Z0-9._-]+/i);
  if (unresolvedBrandMatch) {
    warnings.push(
      `[Unresolved Brand Asset] "${unresolvedBrandMatch[0]}" does not match any uploaded workspace brand asset. Use a valid brand-asset://<id> from Workspace Brand Assets Library or replace with an inline <svg>.`
    );
  }

  if (allowExternalAssets) return warnings;

  const blockedStyles = new Set<string>();
  const blockedScripts = new Set<string>();
  const blockedMedia = new Set<string>();

  const markupWithoutStyles = withoutCommentsAndScripts.replace(
    /<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)(?:<\/style\s*>|$)/gi,
    ''
  );

  // External <link rel="stylesheet" href="...">
  const linkRe = /<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkRe.exec(markupWithoutStyles)) !== null) {
    const attrs = lm[1] || '';
    if (!/\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)/i.test(attrs)) continue;
    const hm = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);
    const href = (hm?.[1] ?? hm?.[2] ?? hm?.[3] ?? '').trim();
    const origin = parseExternalHttpOrigin(href);
    if (origin && !AUDIT_ALLOWED_FONT_STYLE_ORIGINS.has(origin)) {
      blockedStyles.add(href.slice(0, 120));
    }
  }

  // External <script src="...">
  const extScriptRe = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)><\/script>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = extScriptRe.exec(markupWithoutStyles)) !== null) {
    const attrs = sm[1] || '';
    const srcM = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);
    const src = (srcM?.[1] ?? srcM?.[2] ?? srcM?.[3] ?? '').trim();
    if (parseExternalHttpOrigin(src)) {
      blockedScripts.add(src.slice(0, 120));
    }
  }

  // External <img>, <video>, <audio>, <source> src
  const mediaTagRe = /<(?:img|video|audio|source)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  let mm: RegExpExecArray | null;
  while ((mm = mediaTagRe.exec(markupWithoutStyles)) !== null) {
    const attrs = mm[1] || '';
    const srcM = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);
    const src = (srcM?.[1] ?? srcM?.[2] ?? srcM?.[3] ?? '').trim();
    if (parseExternalHttpOrigin(src)) {
      blockedMedia.add(src.slice(0, 120));
    }
  }

  // CSS @import and url(...) inside <style> blocks
  const styleBlockRe = /<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)(?:<\/style\s*>|$)/gi;
  let sb: RegExpExecArray | null;
  while ((sb = styleBlockRe.exec(withoutCommentsAndScripts)) !== null) {
    const css = (sb[1] || '').replace(/\/\*[\s\S]*?\*\//g, ' ');
    const impRe = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')/gi;
    let im: RegExpExecArray | null;
    while ((im = impRe.exec(css)) !== null) {
      const impUrl = (im[1] || im[2] || im[3] || im[4] || im[5] || '').trim();
      const origin = parseExternalHttpOrigin(impUrl);
      if (origin && !AUDIT_ALLOWED_FONT_STYLE_ORIGINS.has(origin)) {
        blockedStyles.add(impUrl.slice(0, 120));
      }
    }
    const urlFnRe = /\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)/gi;
    let um: RegExpExecArray | null;
    while ((um = urlFnRe.exec(css)) !== null) {
      const rawU = (um[1] || um[2] || um[3] || '').trim();
      const origin = parseExternalHttpOrigin(rawU);
      if (origin && !AUDIT_ALLOWED_FONT_BINARY_ORIGINS.has(origin)) {
        blockedMedia.add(rawU.slice(0, 120));
      }
    }
  }

  if (blockedStyles.size > 0) {
    warnings.push(
      `[Sandbox CSP Blocked Stylesheet/Font] External stylesheet(s) blocked by strict 4-CDN font sandbox: ${Array.from(blockedStyles).slice(0, 3).join(', ')}. Use https://fonts.googleapis.com/css2?family=...&display=swap (or https://fonts.bunny.net) for web fonts, and inline <svg> instead of external icon-font stylesheets.`
    );
  }
  if (blockedScripts.size > 0) {
    warnings.push(
      `[Sandbox CSP Blocked Script] External <script src> blocked in strict sandbox: ${Array.from(blockedScripts).slice(0, 3).join(', ')}. Inline self-contained vanilla JS and inline <svg>/<canvas> instead of external CDN scripts.`
    );
  }
  if (blockedMedia.size > 0) {
    warnings.push(
      `[Sandbox CSP Blocked Media] External image/media URL(s) blocked in strict sandbox (img-src/media-src allow data: and blob: only): ${Array.from(blockedMedia).slice(0, 3).join(', ')}. Replace with inline <svg>, data: URI, or pure CSS visuals.`
    );
  }

  return warnings;
}

/**
 * Validates AI-authored prototype HTML before saving:
 * 1. Verifies every inline <script> parses cleanly via `new Function(...)` (blocks broken JS syntax!)
 *    and blocks top-level `location` navigation escapes across `<script>` and HTML `on*` attributes
 *    (without false-positives on `order.location = ...` or local `let location = ...`).
 * 2. Auto-hoists misplaced top-level CSS `@import` statements inside `<style>`, auto-neutralizes bare
 *    host-leaking `<a href="/">` links into `#`, warns on external URLs blocked by the strict 4-CDN
 *    sandbox CSP, and warns about missing multi-screen targets.
 */
export function auditPrototypeHtml(
  rawInputHtml: string,
  existingFiles: Record<string, string> | string[] = {},
  options?: {
    allowExternalAssets?: boolean;
    workspaceResources?: readonly WorkspaceResourceRecord[];
    tier1Resources?: readonly WorkspaceResourceRecord[];
    locale?: UiLocale;
  }
): PrototypeHtmlAuditResult {
  const html = normalizeAuditStyleImportsInHtml(rawInputHtml);
  const warnings: string[] = [];
  const existingSet = new Set<string>();
  const rawKeys = Array.isArray(existingFiles) ? existingFiles : Object.keys(existingFiles || {});
  for (const k of rawKeys) {
    existingSet.add(k);
    const norm = normalizeScreenFilePath(k);
    if (norm) existingSet.add(norm);
  }

  // 1. Check inline <script> syntax (classic via Function constructor, type="module" via ES module validator; never executes code)
  const scriptRe = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script\s*>/gi;
  let match: RegExpExecArray | null;
  let scriptIdx = 0;
  while ((match = scriptRe.exec(html)) !== null) {
    scriptIdx += 1;
    const attrs = match[1] || '';
    const body = (match[2] || '').trim();
    if (!body) continue;
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);
    const rawScriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? '')
      .trim()
      .toLowerCase();
    const scriptTypeEssence = rawScriptType.split(';')[0].trim();
    const isModuleScript = scriptTypeEssence === 'module';
    const isClassicJsScript =
      !scriptTypeEssence ||
      scriptTypeEssence === 'text/javascript' ||
      scriptTypeEssence === 'application/javascript' ||
      scriptTypeEssence === 'text/ecmascript' ||
      scriptTypeEssence === 'application/ecmascript' ||
      scriptTypeEssence === 'javascript';
    if (!isModuleScript && !isClassicJsScript) {
      continue;
    }
    if (isModuleScript) {
      const moduleErr = validateModuleScriptSyntax(body);
      if (moduleErr) {
        return {
          syntaxError: `Inline <script type="module"> #${scriptIdx} JS syntax error: ${moduleErr}`,
          warnings,
          antiSlopFindings: [],
          sanitizedHtml: html,
        };
      }
    } else {
      try {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        new Function(body);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          syntaxError: `Inline <script> #${scriptIdx} JS syntax error: ${msg}`,
          warnings,
          antiSlopFindings: [],
          sanitizedHtml: html,
        };
      }
    }

    // Block direct top-level location navigations that hijack sandboxed srcdoc iframes into host "/"
    if (hasForbiddenTopLevelLocationNavigation(body)) {
      return {
        syntaxError: `Inline <script> #${scriptIdx} contains forbidden location navigation (window.location/location.href/location.search assignment or assign/replace/reload). Remove it and rely strictly on data-nav-target="<file>.html" (or window.HiDesignNav.go) or in-page JS view state.`,
        warnings,
        antiSlopFindings: [],
        sanitizedHtml: html,
      };
    }
  }

  // 1b. Check HTML inline on* event handler attributes outside raw <script>/<style>/<textarea>/<title>/comments
  if (/on[a-z]+\s*=/i.test(html) && (/\blocation\b/.test(html) || /&#/i.test(html))) {
    const markupOnly = html.replace(
      /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<textarea\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/textarea\s*>|$)|<title\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/title\s*>|$)/gi,
      ''
    );
    const tagRe = /<([A-Za-z][A-Za-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tagRe.exec(markupOnly)) !== null) {
      const tagName = tm[1];
      const tagAttrs = tm[2] || '';
      if (!/on[a-z]+\s*=/i.test(tagAttrs) || (!/\blocation\b/.test(tagAttrs) && !/&#/i.test(tagAttrs))) {
        continue;
      }
      AUDIT_ATTR_SCAN_RE.lastIndex = 0;
      let am: RegExpExecArray | null;
      while ((am = AUDIT_ATTR_SCAN_RE.exec(tagAttrs)) !== null) {
        if (am[0].length === 0) {
          AUDIT_ATTR_SCAN_RE.lastIndex += 1;
          continue;
        }
        const attrName = am[2] || '';
        if (!/^on[a-z]+$/i.test(attrName)) continue;
        let rawVal = am[3] ?? am[4] ?? am[5] ?? '';
        if (
          am[5] !== undefined &&
          rawVal.endsWith('/') &&
          am.index + am[0].length === tagAttrs.length
        ) {
          rawVal = rawVal.slice(0, -1);
        }
        const rawCode = decodeAuditAttrEntities(rawVal);
        if (hasForbiddenTopLevelLocationNavigation(rawCode)) {
          return {
            syntaxError: `Inline event handler (<${tagName} ${attrName}="...">) contains forbidden location navigation (window.location/location.href/location.search assignment or assign/replace/reload). Remove it and rely strictly on data-nav-target="<file>.html" (or window.HiDesignNav.go) or in-page JS view state.`,
            warnings,
            antiSlopFindings: [],
            sanitizedHtml: html,
          };
        }
      }
    }
  }

  // 2. Neutralize bare <a href="/"> or <a href="/something"> (non-.html) that could navigate a standalone/srcdoc page to host root
  let bareRootLinkCount = 0;
  const sanitizedHtml = html.replace(
    /<a\b([^>]*?)\bhref\s*=\s*(["'])(\/(?!\/)[^"']*)\2([^>]*)>/gi,
    (full, pre: string, quote: string, hrefVal: string, post: string) => {
      if (/\.html?(?:[?#].*)?$/i.test(hrefVal)) {
        return full;
      }
      bareRootLinkCount += 1;
      return `<a${pre}href=${quote}#${quote} data-original-route=${quote}${hrefVal}${quote}${post}>`;
    }
  );
  if (bareRootLinkCount > 0) {
    warnings.push(
      `Detected ${bareRootLinkCount} root-relative <a href="/..."> link(s) which were neutralized to href="#". Prefer <button type="button"> for in-page navigation and interactive controls.`
    );
  }

  // 3. Warn if data-nav-target, <a href="*.html">, <form action="*.html">, or HiDesignNav.go(...) references screens not yet present in project.files
  const htmlWithoutStyle = sanitizedHtml.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  const missingTargets = new Set<string>();
  const checkTarget = (raw: string) => {
    const parsed = parseNavTarget(raw);
    if (parsed.filePath && !existingSet.has(parsed.filePath)) {
      missingTargets.add(parsed.filePath);
    }
  };
  const navRe = /\bdata-nav-target\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let navMatch: RegExpExecArray | null;
  while ((navMatch = navRe.exec(htmlWithoutStyle)) !== null) {
    const target = (navMatch[1] ?? navMatch[2] ?? '').trim();
    if (target) checkTarget(target);
  }
  const anchorHrefRe = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  let anchorMatch: RegExpExecArray | null;
  while ((anchorMatch = anchorHrefRe.exec(htmlWithoutStyle)) !== null) {
    const rawHref = (anchorMatch[1] ?? anchorMatch[2] ?? '').trim();
    if (rawHref && /\.html?(?:[?#]|$)/i.test(rawHref)) {
      checkTarget(rawHref);
    }
  }
  const formActionRe = /<form\b[^>]*?\baction\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  let formMatch: RegExpExecArray | null;
  while ((formMatch = formActionRe.exec(htmlWithoutStyle)) !== null) {
    const rawAction = (formMatch[1] ?? formMatch[2] ?? '').trim();
    if (rawAction && /\.html?(?:[?#]|$)/i.test(rawAction)) {
      checkTarget(rawAction);
    }
  }
  const submitterActionRe =
    /<(?:button|input)\b[^>]*?\bformaction\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  let subMatch: RegExpExecArray | null;
  while ((subMatch = submitterActionRe.exec(htmlWithoutStyle)) !== null) {
    const rawFormAction = (subMatch[1] ?? subMatch[2] ?? '').trim();
    if (rawFormAction && /\.html?(?:[?#]|$)/i.test(rawFormAction)) {
      checkTarget(rawFormAction);
    }
  }
  const navGoRe =
    /\bHiDesignNav(?:\?\.|\.)go(?:\?\.)?\s*\(\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)(`|\$\{))/g;
  let goMatch: RegExpExecArray | null;
  while ((goMatch = navGoRe.exec(htmlWithoutStyle)) !== null) {
    const tplPrefix = goMatch[3];
    const tplTail = goMatch[4];
    if (tplPrefix !== undefined && tplTail === '${' && !/[?#]/.test(tplPrefix)) {
      continue;
    }
    const rawGo = (goMatch[1] ?? goMatch[2] ?? tplPrefix ?? '').trim();
    if (rawGo) checkTarget(rawGo);
  }
  if (missingTargets.size > 0) {
    warnings.push(
      `Referenced screens not yet created: ${Array.from(missingTargets).join(', ')}. Create them with write_html or convert these links into instant in-page tabs/views.`
    );
  }

  // 3b. Check strict sandbox CSP external asset compatibility & unresolved brand-asset:// / res:// URIs
  warnings.push(
    ...collectSandboxBlockedAssetWarnings(sanitizedHtml, Boolean(options?.allowExternalAssets))
  );
  if (options?.workspaceResources) {
    const resIssues = validateResourceUrisInPrototypeHtml(
      sanitizedHtml,
      options.workspaceResources
    );
    for (const issue of resIssues) {
      warnings.push(issue.message);
    }
  }

  // 3c. Detect empty unexpanded macro-component placeholder shells `<div data-hd-component="res://component/..."></div>`
  const emptyCompShellRe =
    /<([a-zA-Z][a-zA-Z0-9:-]*)\b[^>]*?\bdata-hd-component\s*=\s*(?:"(res:\/\/component\/[^"]+)"|'(res:\/\/component\/[^']+)')[^>]*>\s*<\/\1\s*>/gi;
  const emptyCompUris = new Set<string>();
  let emptyCompMatch: RegExpExecArray | null;
  while ((emptyCompMatch = emptyCompShellRe.exec(sanitizedHtml)) !== null) {
    const uri = (emptyCompMatch[2] || emptyCompMatch[3] || '').trim();
    if (uri) emptyCompUris.add(uri);
  }
  for (const emptyUri of emptyCompUris) {
    warnings.push(
      `[Unexpanded Component Shell] Found empty <... data-hd-component="${emptyUri}"> container with no inner DOM. Workspace components are expand-on-insert macros: call inspect_resource({ uriOrId: "${emptyUri}" }) and embed its returned expandedHtml.`
    );
  }

  // 3d. Deterministic Brand Glossary forbidden-term audit against active Tier-1 glossaries
  let glossaryViolationCount = 0;
  if (options?.tier1Resources && options.tier1Resources.length > 0) {
    const glossaryAudit = lintGlossaryForbiddenTerms({
      content: sanitizedHtml,
      tier1Resources: options.tier1Resources,
      isHtml: true,
      locale: options.locale,
    });
    glossaryViolationCount = glossaryAudit.hits.length;
    if (glossaryAudit.warnings.length > 0) {
      warnings.push(...glossaryAudit.warnings);
    }
  }

  // 4. Deterministic Anti-AI-Slop & visual craft check
  const antiSlopFindings = lintPrototypeAntiSlop(sanitizedHtml);
  if (antiSlopFindings.length > 0) {
    warnings.push(...formatAntiSlopWarningsForAgent(antiSlopFindings));
  }

  return {
    warnings,
    antiSlopFindings,
    ...(glossaryViolationCount > 0 ? { glossaryViolationCount } : {}),
    sanitizedHtml,
  };
}

/**
 * Builds a structured spatial wireframe blueprint from Excalidraw JSON so BOTH multimodal and
 * text-only LLMs (e.g. DeepSeek) accurately understand screens, nested blocks, positions, and arrows.
 */
export function summarizeSketchForPrompt(sketchSceneJson: string): string {
  const sanitizedJson = sanitizeExcalidrawSceneJson(sketchSceneJson).json;
  const live = extractLiveSketchElements(sanitizedJson);
  if (live.length === 0) return '';

  // Resolve hydrated Excalidraw bound texts (containerId -> originalText/text)
  const boundTextByContainer = new Map<string, string>();
  for (const el of live) {
    if (el.type === 'text' && el.containerId) {
      const rawTxt = typeof el.originalText === 'string' ? el.originalText : el.text;
      const cleaned = typeof rawTxt === 'string' ? rawTxt.replace(/\s+/g, ' ').trim() : '';
      if (cleaned) {
        const prev = boundTextByContainer.get(el.containerId);
        boundTextByContainer.set(el.containerId, prev ? `${prev} / ${cleaned}` : cleaned);
      }
    }
  }

  interface NormalizedBox {
    idx: number;
    type: string;
    x: number;
    y: number;
    w: number;
    h: number;
    label: string;
  }

  const shapes: NormalizedBox[] = [];
  const flows: string[] = [];

  live.forEach((el, idx) => {
    if (el.type === 'text' && el.containerId) return;
    const type = String(el.type || 'rectangle').toLowerCase();
    const x = Math.round(Number(el.x) || 0);
    const y = Math.round(Number(el.y) || 0);
    const w = Math.round(Number(el.width) || 0);
    const h = Math.round(Number(el.height) || 0);
    const label = (
      (el.id ? boundTextByContainer.get(el.id) : undefined) ||
      (typeof el.label === 'string' ? el.label : el.label?.text) ||
      (typeof el.originalText === 'string' ? el.originalText : undefined) ||
      (typeof el.text === 'string' ? el.text : '') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();

    if (type === 'arrow' || type === 'line') {
      let dx = w;
      let dy = h;
      if (Array.isArray(el.points) && el.points.length >= 2) {
        const first = el.points[0];
        const last = el.points[el.points.length - 1];
        if (Array.isArray(first) && Array.isArray(last)) {
          dx = Math.round(Number(last[0]) - Number(first[0]));
          dy = Math.round(Number(last[1]) - Number(first[1]));
        }
      }
      if (label || type === 'arrow') {
        flows.push(
          `  - ${type}(${x},${y} -> ${x + dx},${y + dy})${label ? `: "${label}"` : ''}`
        );
      }
      return;
    }

    shapes.push({ idx, type, x, y, w, h, label });
  });

  // Identify top-level outer screen/panel frames (filter nested containers BEFORE capping)
  const candidateFrames = shapes.filter((s) => s.type === 'rectangle' && s.w >= 220 && s.h >= 260);
  const frames = candidateFrames
    .filter(
      (frame) =>
        !candidateFrames.some(
          (other) =>
            other.idx !== frame.idx &&
            other.w * other.h > frame.w * frame.h &&
            frame.x >= other.x - 4 &&
            frame.y >= other.y - 4 &&
            frame.x + frame.w <= other.x + other.w + 4 &&
            frame.y + frame.h <= other.y + other.h + 4
        )
    )
    .sort((a, b) => a.x - b.x || a.y - b.y)
    .slice(0, 8);

  const lines: string[] = [`Current Excalidraw Sketch (${live.length} elements):`];
  const assigned = new Set<number>();

  for (const frame of frames) {
    assigned.add(frame.idx);
    const children = shapes
      .filter(
        (s) =>
          s.idx !== frame.idx &&
          !assigned.has(s.idx) &&
          s.x >= frame.x - 16 &&
          s.y >= frame.y - 16 &&
          s.x + Math.max(0, s.w) <= frame.x + frame.w + 24 &&
          s.y + Math.max(0, s.h) <= frame.y + frame.h + 24
      )
      .sort((a, b) => a.y - b.y || a.x - b.x);
    children.forEach((c) => assigned.add(c.idx));

    const frameTitle = frame.label || `Frame ${frame.w}x${frame.h}`;
    lines.push(`- Screen/Container [${frameTitle}] (${frame.w}x${frame.h} at ${frame.x},${frame.y}):`);
    // Prioritize labeled UI blocks when a dense wireframe screen exceeds 40 nested shapes
    // (e.g. greybox screens with many unnamed lorem bars), then display in natural reading order.
    const selectedChildren =
      children.length > 40
        ? [
            ...children.filter((c) => Boolean(c.label)),
            ...children.filter((c) => !c.label),
          ]
            .slice(0, 40)
            .sort((a, b) => a.y - b.y || a.x - b.x)
        : children;
    for (const c of selectedChildren) {
      const desc = c.label ? `"${c.label}"` : `${c.type}`;
      lines.push(`    * ${desc} (${c.type} ${c.w}x${c.h} @ ${c.x - frame.x},${c.y - frame.y})`);
    }
    if (children.length > 40) {
      lines.push(`    * ... (+${children.length - 40} more nested elements)`);
    }
  }

  const standalone = shapes
    .filter((s) => !assigned.has(s.idx) && (s.label || s.type !== 'line'))
    .sort((a, b) => {
      const aLabeled = a.label ? 0 : 1;
      const bLabeled = b.label ? 0 : 1;
      return aLabeled - bLabeled || a.y - b.y || a.x - b.x;
    });

  if (standalone.length > 0) {
    lines.push('- Standalone Canvas Elements / Sticky Notes:');
    for (const s of standalone.slice(0, 48)) {
      const desc = s.label ? `"${s.label}"` : s.type;
      lines.push(`    * ${desc} (${s.type} ${s.w}x${s.h} @ ${s.x},${s.y})`);
    }
  }

  if (flows.length > 0) {
    lines.push('- Connectors / Flows:');
    lines.push(...flows.slice(0, 32));
  }

  return lines.join('\n').slice(0, 9600);
}

export {
  formatIdeaFeatureActionLabel,
  normalizeLegacyIdeaTraceLabel,
  sanitizeIdeaFeatureTag,
  sanitizeIdeaFeatureTitle,
};

/**
 * Builds the sanitized Step 03 product feature context injected into Stage 1/2/3 system prompts
 * without letting legacy persisted `surface.title` strings (such as "首版功能范围") leak back.
 */
export function buildIdeaFeaturePromptContext(effectiveScope: EffectiveIdeaScope): {
  title: string;
  resolvedDecisions: string;
  step03Checklist: string;
} {
  if (!effectiveScope.surface) {
    return {
      title: '产品功能',
      resolvedDecisions: '',
      step03Checklist: 'Current Step 03 Product Feature Checklist: (empty — not generated yet)',
    };
  }
  const title = sanitizeIdeaFeatureTitle(effectiveScope.surface.title);
  const resolvedDecisions =
    effectiveScope.selectedLabels.length > 0
      ? `- ${title}: ${effectiveScope.selectedLabels.join('、')}`
      : '';
  const step03Checklist = `Current Step 03 Product Feature Checklist「${title}」(${effectiveScope.surface.kind}):\n${effectiveScope.surface.options
    .map((o) => {
      const checked = effectiveScope.selectedIds.includes(o.id);
      return `- [${checked ? 'x' : ' '}] ${o.id}: ${o.label}${o.description ? ` — ${o.description}` : ''}`;
    })
    .join('\n')}`;
  return { title, resolvedDecisions, step03Checklist };
}

/**
 * Builds the Stage 2 (Sketch) system instructions combining orthogonal wireframe configuration
 * (visual style × target device × single/multi-screen layout), domain neutrality, native
 * Excalidraw properties, and multi-screen element budget guidance.
 */
export function buildSketchStageSystemRules(opts: {
  wireframeTemplateSlug: string;
  wireframeConfig?: ProjectRecord['productGraph']['wireframeConfig'];
  existingPrototypeScreenCount: number;
  locale?: 'zh' | 'en';
}): string {
  const isEn = opts.locale === 'en';
  const langWord = isEn ? 'English' : 'Chinese';
  const resolved = resolveWireframeConfig(opts.wireframeTemplateSlug, opts.wireframeConfig);
  const preset = getWireframeTemplatePreset(resolved.styleSlug);
  const directive = buildWireframePromptDirective(opts.wireframeTemplateSlug, opts.wireframeConfig);

  const deviceInstruction =
    resolved.effectiveDevice === 'desktop'
      ? `TARGET DEVICE = DESKTOP (strict): Draw desktop web/app viewport frame(s) (~960–1160px wide for single screen; ~520–620×420–500px per screen in multi-screen flow). Do NOT draw phone notches or mobile bottom tab bars unless the user explicitly overrides in this chat turn.`
      : resolved.effectiveDevice === 'mobile'
        ? `TARGET DEVICE = MOBILE (strict): Draw rounded mobile phone frame(s) (~300–360×600–680px, roundness: true, subtle top status bar & mobile-first ergonomics). Do NOT draw desktop browser chrome or desktop sidebars unless the user explicitly overrides in this chat turn.`
        : `TARGET DEVICE = AUTO: Infer desktop vs mobile strictly from the active Product Brief, Selected Product Direction, and user prompt (never assume desktop if the brief describes a mobile app or mini-program).`;

  const multiFlowArrowGuidance =
    resolved.styleSlug === 'wireframe-sketch'
      ? `hand-drawn numbered step arrows (roughness: 1, strokeWidth: 2, strokeColor: "#574f44" or "#d8482b", fontFamily: "hand") with verb-first ${langWord} triggers ("① ...", "② ...")`
      : resolved.styleSlug === 'wireframe-annotated'
        ? `crisp coral redline dashed numbered step arrows (roughness: 0, strokeStyle: "dashed", strokeColor: "#d8482b", strokeWidth: 2) with verb-first ${langWord} triggers ("① ...", "② ..."), paired with numbered pins and a unified SPEC panel`
        : `crisp dashed numbered step arrows (roughness: 0, strokeStyle: "dashed", strokeColor: "#2f6df0" or "#52525b", strokeWidth: 2) with verb-first ${langWord} triggers ("① ...", "② ...")`;

  const layoutInstruction =
    resolved.effectiveLayout === 'single'
      ? `SCREEN LAYOUT = SINGLE SCREEN (strict): Focus on ONE comprehensive primary screen with clear spatial hierarchy and domain details (plus paired SPEC panel if using wireframe-annotated, or sticky notes if using wireframe-sketch).`
      : resolved.effectiveLayout === 'multi-flow'
        ? `SCREEN LAYOUT = MULTI-SCREEN FLOW (strict): Arrange 2–4 core screens from the confirmed product features horizontally left-to-right (110–140px spacing), titled underneath ("01 ...", "02 ...", "03 ..."), connected by ${multiFlowArrowGuidance}.`
        : `SCREEN LAYOUT = AUTO: Choose single focused screen OR 2–4 connected flow screens naturally based on the Product Brief and Confirmed Product Features (when drawing multiple screens, connect them with ${multiFlowArrowGuidance}).`;

  return [
    `STRICT STAGE BOUNDARY — YOU ARE IN STAGE 2 (草图 SKETCH) ONLY:`,
    `- Your ONLY job in SKETCH stage is to architect or refine low-fidelity Excalidraw wireframes via \`generate_wireframe_sketch\` (for full/new wireframes or \`mode="append"\`) and \`patch_sketch_elements\` (for targeted localized edits, updating/deleting/adding specific elements, or tidying freehand strokes without wiping unselected elements), or audit wireframe flow completeness via \`run_design_review\`.`,
    `- LOCALIZED REFINEMENT & SELECTION PRIORITY: Whenever the user has selected specific canvas elements (\`Selected Sketch Elements\` in context) OR asks for a localized edit to an existing wireframe (e.g. changing a button/card/header, adding a modal/empty state, deleting an element, or tidying freehand strokes), you MUST prefer \`patch_sketch_elements\` so unselected elements remain intact! Only use \`generate_wireframe_sketch(mode="replace")\` when drawing from scratch or explicitly asked to redraw the entire canvas.`,
    `- STAGE 2 WIREFRAME DESIGN REVIEW (\`run_design_review\`): When asked to review/audit the sketch, inspect for interaction dead-ends (screens with no back/exit/next flow arrow), missing empty/loading/error states, unclear primary CTA hierarchy, and missing P0 features from Stage 1, and publish actionable findings via \`run_design_review\` (and call \`resolve_critiques\` right after fixing open critique items via \`patch_sketch_elements\`).`,
    `- ORTHOGONAL WIREFRAME CONFIGURATION (${directive}):`,
    `  * Visual style "${resolved.styleSlug}" governs ONLY strokes, fills, roughness (default ${preset.defaultRoughness}), palette, annotations, and canvas background — NEVER let the style override Target Device or Screen Layout.`,
    `  * ${deviceInstruction}`,
    `  * ${layoutInstruction}`,
    `  * If the user's current chat prompt explicitly requests a different device or screen count, honor the user's explicit instruction.`,
    `- 100% DOMAIN-DRIVEN CONTENT (NO TEMPLATE BIAS): Derive every screen, navigation pattern, control, and region strictly from the active Product Brief, Selected Product Direction, and Confirmed Product Features. NEVER inject unrequested SaaS KPI rows/charts, marketing Hero/logo walls/footers, or generic checkout steps into unrelated products (e.g. podcasts, music players, editors, booking tools, content apps).`,
    `- NATIVE EXCALIDRAW STYLING CAPABILITIES: \`generate_wireframe_sketch\` natively supports \`strokeStyle\` ("solid" | "dashed" | "dotted"), \`strokeWidth\` (1–4), \`fillStyle\` ("solid" | "hachure" | "cross-hatch" | "zigzag"), \`roughness\` (0 crisp / 1 hand-drawn / 2 loose), \`fontFamily\` ("hand" | "sans" | "mono"), \`fontSize\`, \`textAlign\` ("left" | "center" | "right"), \`verticalAlign\` ("top" | "middle" | "bottom"), \`textColor\`, \`opacity\` (10–100), \`roundness\` (true/false), \`points\` (multi-point polyline/elbow routing), and \`startArrowhead\`/\`endArrowhead\`. On container panels wrapping nested child blocks, set \`textAlign: "left", verticalAlign: "top"\` (or a standalone top-left \`text\` heading) so labels never collide with child cards.`,
    `- LARGE MULTI-SCREEN BUDGET: Each \`generate_wireframe_sketch\` call supports up to ${MAX_AGENT_SKETCH_ELEMENTS} elements (plenty for rich 3–4 screen flows in a single call). To add extra screens or annotations without overwriting existing canvas elements (or if continuing past ${MAX_AGENT_SKETCH_ELEMENTS} elements), call \`generate_wireframe_sketch\` with \`mode: "append"\` (up to ${MAX_TOTAL_SKETCH_ELEMENTS} total elements).`,
    `- NO METADATA HEADER STAMPS OR CALENDAR DATES: NEVER place calendar dates, timestamps, version numbers, viewport/device dimensions, or fidelity labels anywhere on the wireframe canvas (neither as top-right meta text, pill badges, nor suffixes on titles). Keep every text element focused strictly on genuine ${langWord} product screen titles, UI components, and concise UX interaction notes.`,
    `- NEVER output HTML code directly. If the user asks to turn the sketch into an interactive HTML prototype, call \`propose_stage_action\` targeting \`prototype\`.`,
    opts.existingPrototypeScreenCount > 0
      ? `- EXISTING PROTOTYPE NOTE: This project already has ${opts.existingPrototypeScreenCount} Prototype page(s). End your reply briefly summarizing the updated wireframe structure and letting the user know they can keep adjusting the sketch or sync to the prototype when ready.`
      : `- End your reply briefly summarizing the wireframe structure and letting the user know they can keep adjusting the sketch or convert it into an interactive prototype when ready.`,
  ].join('\n');
}

export interface BuildPrototypeStageSystemRulesOptions {
  wireframeTemplateSlug?: string;
  wireframeConfig?: ProjectRecord['productGraph']['wireframeConfig'];
  prototypeConfig?: PrototypeConfig;
  sketchScreenCount?: number;
  hasSketch?: boolean;
  sketchIsStale?: boolean;
  hasExistingPrototype: boolean;
  existingScreenCount?: number;
  syncSource?: AgentRunRequest['syncSource'];
  locale?: 'zh' | 'en';
}

/**
 * Builds the Stage 3 (Prototype) system instructions with 100% domain-driven content rules,
 * capability-driven adaptive interactivity, declarative DOM view-state slots, and orthogonal
 * target-device / screen-architecture continuity carried forward from Stage 2 (`resolveWireframeConfig`)
 * and Stage 3 (`prototypeConfig`).
 */
export function buildPrototypeStageSystemRules(
  opts: BuildPrototypeStageSystemRulesOptions
): string {
  const resolved = resolveWireframeConfig(
    opts.wireframeTemplateSlug || 'wireframe-sketch',
    opts.wireframeConfig
  );
  const activeSketchScreens = !opts.sketchIsStale ? Math.max(0, opts.sketchScreenCount || 0) : 0;
  const explicitArch = normalizePrototypeArchitecture(opts.prototypeConfig?.architecture);
  const existingScreenCount =
    typeof opts.existingScreenCount === 'number'
      ? Math.max(0, opts.existingScreenCount)
      : opts.hasExistingPrototype
        ? 1
        : 0;

  const deviceInstruction =
    resolved.effectiveDevice === 'mobile'
      ? `TARGET DEVICE = MOBILE (strict): Build a mobile-first web application layout (fluid single-column flow up to mobile width, comfortable ≥44px touch targets, thumb-reachable navigation, sheets, and primary actions). NEVER draw a fake phone bezel, hardware frame, or notch inside the HTML — HiDesign's preview canvas already provides the mobile viewport frame.`
      : resolved.effectiveDevice === 'desktop'
        ? `TARGET DEVICE = DESKTOP (strict): Build a desktop-first responsive layout that breathes nicely at desktop widths while staying clean inside split-pane canvases (760px–960px) and collapsing gracefully on narrow screens.`
        : `TARGET DEVICE = AUTO: Infer desktop vs mobile ergonomics strictly from the active Product Brief, Selected Product Direction, and (when non-stale) Stage 2 Sketch proportions. Whenever the product is mobile-targeted, use mobile-first ergonomics (≥44px touch targets) and NEVER draw a fake phone bezel or hardware frame inside the HTML.`;

  const entryHint = opts.prototypeConfig?.entryFilePath?.trim() || 'index.html';
  const pageOrgInstruction =
    explicitArch === 'multi-page'
      ? `PAGE ARCHITECTURE = MULTI-SCREEN FLOW (explicit multi-page${activeSketchScreens >= 2 ? `, Sketch has ${activeSketchScreens} screens` : ''}): Author coordinated, self-contained \`.html\` screens (starting with \`${entryHint}\`) linked via \`data-nav-target="<file>.html"\` (create EVERY referenced \`.html\` file via \`write_html\` in this run). Never reference external shared.css/shared.js — keep every file self-contained.`
      : explicitArch === 'single-spa'
        ? existingScreenCount >= 2
          ? `PAGE ARCHITECTURE = SINGLE SCREEN FOCUS (explicit single-file SPA): Currently ${existingScreenCount} separate \`.html\` screens exist. Build one comprehensive, cohesive interactive SPA inside the single entry page (\`${entryHint}\`), organizing sub-views, tabs, detail drawers, and modals cleanly in-page. When consolidating or switching back to single-page SPA, read every existing screen via \`read_html\`, fold all valuable workflows into \`${entryHint}\` (replacing cross-page \`data-nav-target\` / \`<a href="*.html">\` links with instant in-page switching), and call \`delete_html\` on EVERY redundant secondary \`.html\` screen so ONLY ONE \`.html\` file remains.`
          : `PAGE ARCHITECTURE = SINGLE SCREEN FOCUS (explicit single-file SPA): Build one comprehensive, cohesive interactive SPA inside \`${entryHint}\`, organizing sub-views, tabs, detail drawers, and modals cleanly in-page without splitting into extra \`.html\` files unless the user explicitly asks to split.`
        : resolved.effectiveLayout === 'multi-flow'
          ? `PAGE ARCHITECTURE = MULTI-SCREEN FLOW${activeSketchScreens >= 2 ? ` (Sketch has ${activeSketchScreens} screens)` : ''}: Organize the workflow naturally across coordinated self-contained \`.html\` screens connected via \`data-nav-target="<file>.html"\` (creating EVERY referenced \`.html\` file via \`write_html\` in this run) OR a cohesive multi-view SPA in \`${entryHint}\` so every flow step is reachable with zero dead links.`
          : resolved.effectiveLayout === 'single'
            ? existingScreenCount >= 2 && opts.syncSource
              ? `PAGE ARCHITECTURE = SINGLE SCREEN FOCUS (Stage 2 single layout synced onto ${existingScreenCount} existing screens): Consolidate the active flow into one comprehensive primary SPA (\`${entryHint}\`) using inline detail panels, tabs, drawers, or modals, and call \`delete_html\` on obsolete secondary \`.html\` screens (plus \`set_prototype_architecture\`) if the user's single-screen layout supersedes them.`
              : `PAGE ARCHITECTURE = SINGLE SCREEN FOCUS: Concentrate deeply on one comprehensive primary screen (\`${entryHint}\`), using inline detail panels, tabs, drawers, or modals where appropriate for the domain.`
            : activeSketchScreens >= 2
              ? `PAGE ARCHITECTURE = MULTI-SCREEN FLOW (Sketch has ${activeSketchScreens} screens): Preserve the multi-screen flow naturally — create coordinated self-contained \`.html\` files linked via \`data-nav-target="<file>.html"\` (creating EVERY referenced \`.html\` file via \`write_html\` in this run) OR build a cohesive multi-view SPA in \`${entryHint}\` where every step in the flow is smoothly reachable.`
              : activeSketchScreens === 1
                ? existingScreenCount >= 2 && opts.syncSource
                  ? `PAGE ARCHITECTURE = SINGLE SCREEN FOCUS (Sketch has 1 screen synced onto ${existingScreenCount} existing screens): Consolidate the active flow into one comprehensive primary SPA (\`${entryHint}\`) using inline detail panels, tabs, drawers, or modals, and call \`delete_html\` on obsolete secondary \`.html\` screens if the 1-screen sketch supersedes them.`
                  : `PAGE ARCHITECTURE = SINGLE SCREEN FOCUS (Sketch has 1 screen): Concentrate deeply on one comprehensive primary screen (\`${entryHint}\`), using inline detail panels, tabs, drawers, or modals where appropriate for the domain.`
                : `PAGE ARCHITECTURE = ADAPTIVE (auto): Organize naturally as either a rich interactive single-page app (\`${entryHint}\`) or coordinated self-contained multi-page \`.html\` screens (connected via \`data-nav-target\`) matching the product's real scope and workflow complexity.`;

  return [
    `STRICT STAGE BOUNDARY & SHOWCASE-GRADE PROTOTYPE CONTRACT — STAGE 3 (原型 PROTOTYPE):`,
    `- Build a CLIENT-PRESENTABLE, NEAR-COMPLETE, REAL INTERACTIVE WEB APPLICATION in HTML5 + CSS + vanilla JS — NEVER a hollow skeleton, static mockup, or half-finished demo!`,
    opts.syncSource && opts.hasExistingPrototype
      ? `- UPSTREAM SYNC UPDATE (${opts.syncSource}): The user returned to an earlier stage, updated their Idea/Sketch, and explicitly asked to sync this existing prototype. Faithfully reflect the latest Brief, Selected Product Direction, Confirmed Product Features, and (unless bypassed) Sketch layout across the relevant page(s), while preserving high interactive polish and valid multi-screen links.`
      : '',
    `- 100% DOMAIN-DRIVEN CONTENT (NO TEMPLATE BIAS): Derive every screen, layout archetype, navigation structure, density, visual artwork, copy, and interactive control strictly from the active Product Brief, Selected Product Direction, Confirmed Product Features, and (when non-stale) Stage 2 Sketch. NEVER inject unrequested business patterns (such as SaaS KPI cards/charts, media/audio players, pricing tables, checkout flows, or marketing hero/footer skeletons) into unrelated products.`,
    `- DEVICE & SCREEN CONTINUITY (${resolved.effectiveDevice} / ${explicitArch !== 'auto' ? explicitArch : resolved.effectiveLayout}):`,
    `  * ${deviceInstruction}`,
    `  * ${pageOrgInstruction}`,
    `  * If the user's current chat prompt explicitly requests switching between single-page SPA and multi-page flow, honor the user's explicit instruction and keep \`prototypeConfig\` synchronized via \`set_prototype_architecture\`.`,
    `- SELF-CONTAINED MULTI-FILE TOOLCHAIN & CROSS-PAGE RUNTIME:`,
    `  * Every \`.html\` file MUST be 100% self-contained (inline \`<style>\` and \`<script>\` — never link external \`shared.css\` or \`shared.js\`).`,
    `  * Use \`read_html\` to inspect any other screen in \`Existing Screens\` before modifying cross-page links, consolidating pages into a single SPA, or updating secondary pages — never guess another screen's HTML.`,
    `  * Use \`rename_screen\` to rename a page title/filename (automatically rewrites all cross-page links), \`reorder_screens\` to adjust page flow/entry screen, \`delete_html\` to remove redundant pages (auto-backed up in Version Tree), and \`set_prototype_architecture\` whenever switching between \`single-spa\`, \`multi-page\`, and \`auto\`.`,
    `  * When merging/switching a multi-page prototype back to single-page SPA: (1) read every secondary page via \`read_html\`, (2) consolidate all views/tabs/drawers into the entry \`.html\` screen with instant in-page switching and ZERO residual \`data-nav-target="*.html"\` / \`<a href="*.html">\` links to removed pages, (3) call \`delete_html\` on EVERY obsolete secondary page so only 1 \`.html\` file remains, and (4) call \`set_prototype_architecture\` with \`architecture: "single-spa"\`.`,
    `  * For cross-page state and query params, use \`window.HiDesignNav\` (\`go(target, params)\`, \`back()\`, \`getParams()\`, and \`window.addEventListener('hidesign:navchange', ...)\`) and \`window.HiDesignStore\` (\`get(key)\`, \`set(key, val)\`, \`subscribe(fn)\` to re-render when sibling pages mutate shared state) — both are pre-injected in \`<head>\` inside HiDesign's sandbox without needing \`localStorage\` or \`window.location\`.`,
    `- DECLARATIVE NATIVE VIEW STATES CONTRACT:`,
    `  * Keep persistent navigation chrome (\`<header>\`, \`<nav>\`, \`<aside>\`) OUTSIDE state slots so users never lose orientation when switching view states.`,
    `  * Inside \`<main>\` (or \`data-hidesign-main\`), wrap the primary content with \`data-hidesign-state-view="populated"\` and provide authentic, domain-specific sibling slots: \`data-hidesign-state-view="empty"\` (first-run guidance + primary CTA with \`data-hidesign-recover="populated"\`), \`data-hidesign-state-view="loading"\` (structural skeleton mirroring the page layout), and \`data-hidesign-state-view="error"\` (calm failure guidance + retry button with \`data-hidesign-recover="populated"\`). Optionally listen to \`hidesign:statechange\` or define \`window.__HIDESIGN_SET_STATE__(mode)\`.`,
    `- ZERO DEAD BUTTONS & ZERO HOST NAVIGATION LEAKS:`,
    `  * NEVER write <a href="/">, <a href="/...">, unguarded <form> elements without event.preventDefault(), or JS navigations like window.location.href = ..., location.assign(...), location.replace(...)! (HiDesign automatically intercepts [data-nav-target] clicks for multi-screen switching — NEVER add a redundant location.href redirect listener!) Every in-page navigation tab, card, filter, modal trigger, and interactive control MUST be a <button type="button"> wired to real JS state handlers.`,
    `  * If you use multi-page navigation via data-nav-target="<file>.html", you MUST create every referenced .html file via write_html in the same run; otherwise implement instant in-page view/tab/drawer switching so 100% of buttons respond immediately!`,
    `- CAPABILITY-DRIVEN DATA & INTERACTIVITY (ADAPTIVE TO DOMAIN):`,
    `  * Populate authentic, domain-specific ${opts.locale === 'en' ? 'English' : 'Chinese'} copy and an item count appropriate to the product's natural density (a focused utility or single-record workspace may show 1–4 items; a list, schedule, feed, or catalog may show 5–10 realistic records — never pad with filler items to hit an arbitrary quota).`,
    opts.prototypeConfig?.allowExternalAssets
      ? `  * EXTERNAL CDN & ASSET SANDBOX ESCAPE HATCH ENABLED (\`allowExternalAssets: true\`): This project's sandbox CSP explicitly permits external HTTPS scripts/modules (\`<script src="https://...">\`, \`<script type="importmap">\`, \`<script type="module">\`, e.g. \`Phaser\`, \`PixiJS\`, \`Three.js\`), external HTTPS stylesheets, and HTTPS image/audio/binary fetches when needed by the domain, while still preferring clean inline SVG icons for standard UI controls.`
      : `  * Use bespoke inline SVG icons, diagrams, or domain visuals only where they clarify the product; NEVER rely on external image, audio, script, or icon-font CDN URLs that are blocked by the sandbox or break offline.`,
    `- WEB FONTS, ARTISTIC TYPOGRAPHY & MULTI-PAGE FONT CONSISTENCY:`,
    `  * PRIORITY 1 — WORKSPACE CUSTOM FONTS (\`res://font/*\`): Whenever \`ACTIVE PROJECT DESIGN RESOURCES (TIER 1)\` or the active Design System links a workspace custom font (\`res://font/*\`), its \`@font-face\` rule is ALREADY pre-injected offline in the sandbox and exported bundles. Reference its exact CSS \`font-family\` name directly in \`--font-display\` / \`--font-body\` / \`--font-mono\` (and strictly honor any \`STRICT WEIGHT GUARD\`, e.g. \`font-weight: 400; font-synthesis: none;\`). NEVER try to load a workspace custom font from \`fonts.googleapis.com\`, and NEVER override an official Brand Kit / Design System workspace font with an unrelated Google Font unless the user explicitly asks to switch typefaces.`,
    `  * HiDesign's prototype sandbox CSP natively permits webfont stylesheets from \`https://fonts.googleapis.com\` (as well as \`https://fonts.bunny.net\`, \`https://use.typekit.net\`, and \`https://fonts.font.im\`). Load web fonts via \`<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=...&display=swap">\` inside \`<head>\` (if using CSS \`@import\`, it MUST sit at the very top of \`<style>\` before \`:root\`).`,
    `  * Whenever the user asks for an artistic, calligraphic, handwritten, editorial, signage, or rounded typeface (e.g. "艺术字体", "手写体", "毛笔字", "招牌字", "圆体", "复古衬线") OR the active Design System specifies open-source web fonts, load a genuine Google Font rather than relying solely on plain OS Kaiti/Songti: e.g. Chinese expressive faces \`Ma Shan Zheng\` (马善政毛笔书), \`ZCOOL XiaoWei\` (站酷小薇体 — refined artistic signage), \`ZCOOL KuaiLe\` (站酷快乐体 — playful rounded signage), \`ZCOOL QingKe HuangYou\` (站酷庆科黄油体), \`LXGW WenKai TC\` (霞鹜文楷), \`Long Cang\` (龙藏体), \`Zhi Mang Xing\` (志莽行书), \`Liu Jian Mao Cao\` (流江毛草), \`Noto Serif SC\` (思源宋体 400/600/700); Latin faces \`Fraunces\`, \`Playfair Display\`, \`Newsreader\`, \`Source Serif 4\`, \`Syne\`, \`Bricolage Grotesque\`, \`Space Grotesk\`, \`Plus Jakarta Sans\`, \`Nunito\`, \`Fredoka\`, \`Mona Sans\`, \`Geist\`, \`Inter\`, \`JetBrains Mono\`.`,
    `  * Font Stack & Weight Craft: Always place Latin typefaces BEFORE CJK typefaces in \`font-family\` stacks (so CJK fonts' built-in ASCII glyphs never hijack English words or numerals) and end with cross-platform macOS/Windows CJK fallbacks. Keep single-weight brush/artistic CJK fonts (\`Ma Shan Zheng\`, \`ZCOOL XiaoWei\`, \`ZCOOL KuaiLe\`, \`Long Cang\`, \`Kaiti SC\`, \`STKaiti\`) at natural \`font-weight: 400\` (avoid synthetic \`700\`/\`800\` faux-bold that smears strokes), and reserve artistic faces for brand marks / display headings while keeping body copy, prices, and buttons crisp and scannable.`,
    `  * Multi-Screen Typography Parity: When a multi-page prototype has 2+ \`.html\` screens and the user requests a typography, palette, or brand-style change (unless explicitly scoped to one page), inspect sibling screens with \`read_html\` and apply the \`<link>\` + CSS token update across ALL screens so navigation stays visually cohesive.`,
    `  * Live Design-System Token Hygiene: Express every surface, text tier, border, hover/active state, accent tint, radius, and font family through semantic CSS custom properties (\`var(--bg)\`, \`var(--surface)\`, \`var(--surface-warm)\`, \`var(--fg)\`, \`var(--muted)\`, \`var(--border)\`, \`var(--accent)\`, \`var(--accent-on)\`, \`var(--accent-hover)\`, \`var(--accent-active)\`, \`var(--radius-sm)\`, \`var(--radius-md)\`, \`var(--radius-lg)\`, \`var(--font-display)\`, \`var(--font-body)\`, \`var(--font-mono)\`, or \`color-mix(in srgb, var(--accent) ..., var(--bg))\`) rather than hardcoded hex colors so switching Design Systems or Light/Dark polarity hot-swaps cleanly across all screens.`,
    `  * Wire genuine working vanilla JS state for whichever capabilities the user's domain actually requires: navigation/view switching, detail inspection, search/filter/sort for collections, create/edit/toggle/submit flows with inline validation & calm confirmation feedback for stateful workflows, and domain-native controls tailored specifically to the brief.`,
    `- HIDDEN OVERLAYS: Closed modals, bottom sheets, and drawers MUST use \`display: none\` (or \`visibility: hidden; opacity: 0; pointer-events: none;\`) so inactive overlays never ghost-bleed behind the main canvas.`,
    `- ZERO JS ERRORS: Null-check DOM lookups, avoid state property name collisions, wrap history.replaceState in try/catch, and ensure clean vanilla JS syntax (write_html automatically validates script syntax).`,
    `- CROSS-MODULE STATE SYNC (CRITICAL):`,
    `  * Whenever the user asks in chat to adopt/fix/address design review findings (e.g. "采纳并修改所有意见", "修复审查清单里的问题", "把第1、2条建议改了"), FIRST apply the real HTML changes via \`write_html\` / \`patch_html\`, and THEN IMMEDIATELY call \`resolve_critiques\` with the fixed critique IDs (or \`resolveAll: true\`) so the top-right「审查」checklist badge updates to 0 / resolved automatically!`,
    `  * Whenever the user asks in chat to fix canvas pin comments or guest feedback, FIRST apply the HTML fixes and THEN IMMEDIATELY call \`resolve_comments\` with the fixed comment IDs (or \`resolveAll: true\`).`,
    `  * On a blank project or new screen call write_html; on localized edits to an existing screen prefer patch_html (supports whitespace-normalized search/replace, direct dataOdId or CSS selector node replacement, and atomic batch patches[]); on >48KB screens use read_html({ filePath, startLine, endLine }) to inspect lines past the preview window before editing so trailing <script> logic is never truncated; when asked to audit/review call run_design_review.`,
  ]
    .filter(Boolean)
    .join('\n');
}

function registerOrUpdateScreen(
  project: ProjectRecord,
  filePath: string,
  title?: string,
  purpose?: string
) {
  const existing = project.productGraph.screens.find((s) => s.filePath === filePath);
  if (!existing) {
    const idx = project.productGraph.screens.length + 1;
    project.productGraph.screens.push({
      id: `scr-${Date.now()}-${idx}`,
      code: String(idx).padStart(2, '0'),
      title: title?.trim() || filePath.replace(/\.html$/i, ''),
      route: `/${filePath.replace(/\.html$/i, '')}`,
      filePath,
      purpose: purpose?.trim() || title?.trim() || '新建交互页面',
    });
  } else {
    if (title?.trim()) existing.title = title.trim();
    if (purpose?.trim()) existing.purpose = purpose.trim();
  }
}

export type DesignSystemStyleMood = 'minimal' | 'editorial' | 'bold' | 'dark' | 'soft';

export function normalizeDesignSystemStyleMood(
  raw: string | null | undefined
): DesignSystemStyleMood | undefined {
  const cleaned = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!cleaned) return undefined;
  if (
    cleaned === 'minimal' ||
    cleaned === 'editorial' ||
    cleaned === 'bold' ||
    cleaned === 'dark' ||
    cleaned === 'soft'
  ) {
    return cleaned;
  }
  if (/dark|night|noir|midnight|暗|深色|黑/.test(cleaned)) return 'dark';
  if (/editorial|serif|magazine|book|paper|编辑|杂志|衬线|书/.test(cleaned)) return 'editorial';
  if (/bold|brutal|high[- ]?contrast|sharp|neo|硬朗|粗犷|高对比/.test(cleaned)) return 'bold';
  if (/soft|warm|round|pastel|cozy|playful|柔和|圆润|温暖/.test(cleaned)) return 'soft';
  return 'minimal';
}

const optionalRadiusPxSchema = z.preprocess((v) => {
  if (v === null || v === undefined || v === '') return undefined;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') {
    const match = v.match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : undefined;
  }
  return undefined;
}, z.number().optional());

const optionalSketchNumberSchema = z.preprocess((v) => {
  if (v === null) return null;
  if (v === undefined) return undefined;
  if (typeof v === 'string' && !v.trim()) return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}, z.number().nullish());

const optionalSketchFontFamilySchema = z.preprocess((v) => {
  if (v === null || v === undefined) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string') return v;
  return undefined;
}, z.string().nullish());

const optionalSketchRoundnessSchema = z.preprocess((v) => {
  if (v === null || v === undefined) return v;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'object') return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'none' || s === 'sharp') return false;
    if (s === 'true' || s === '1' || s === 'round') return true;
  }
  return undefined;
}, z.boolean().nullish());

/**
 * Provider-universal Zod schema for `generate_wireframe_sketch`.
 * Emits strictly OpenAPI-3.0 / Gemini / OpenAI / Anthropic safe JSON Schema primitives
 * (no array `type` unions, no empty `object` records, no brittle nested array bounds) while
 * tolerating imperfect LLM argument types via `z.preprocess`.
 */
export const GENERATE_WIREFRAME_SKETCH_PARAMETERS = z.object({
  label: z.string().default('线框草图').describe('Short Chinese label describing this wireframe'),
  mode: z
    .enum(['replace', 'append'])
    .optional()
    .default('replace')
    .describe('Use "replace" (default) to redraw the canvas, or "append" to add screens/annotations onto existing elements without overwriting'),
  syncedWithUpstream: z
    .boolean()
    .optional()
    .describe('Set true when this sketch update incorporates the latest Stage 1 (Idea) changes to clear the upstream drift banner'),
  elements: z
    .array(
      z.object({
        type: z.string().default('rectangle'),
        x: optionalSketchNumberSchema.describe('Canvas X coordinate in pixels (default 80)'),
        y: optionalSketchNumberSchema.describe('Canvas Y coordinate in pixels (default 80)'),
        width: optionalSketchNumberSchema,
        height: optionalSketchNumberSchema,
        points: z
          .array(z.array(z.coerce.number()))
          .nullish()
          .describe('Optional relative [dx, dy] polyline points (2–24 pairs) for multi-segment line/arrow routing or trend curves'),
        label: z.string().nullish(),
        text: z.string().nullish(),
        strokeColor: z.string().nullish(),
        textColor: z
          .string()
          .nullish()
          .describe('Optional explicit text/label ink color (e.g. "#ffffff" on dark primary buttons or pins)'),
        backgroundColor: z.string().nullish(),
        fillStyle: z
          .string()
          .nullish()
          .describe('Excalidraw fillStyle: "solid" | "hachure" | "cross-hatch" | "zigzag"'),
        strokeStyle: z
          .string()
          .nullish()
          .describe('Excalidraw strokeStyle: "solid" | "dashed" | "dotted"'),
        strokeWidth: optionalSketchNumberSchema.describe('Stroke thickness 1 (thin hairline) to 4 (bold frame)'),
        roughness: optionalSketchNumberSchema.describe('Excalidraw roughness: 0 (crisp architectural), 1 (hand-drawn), 2 (loose)'),
        opacity: optionalSketchNumberSchema.describe('Opacity 10–100 (or 0.1–1.0)'),
        fontSize: optionalSketchNumberSchema,
        fontFamily: optionalSketchFontFamilySchema.describe('Font family preset: "hand" | "sans" | "mono" (or Excalidraw numeric font id)'),
        textAlign: z
          .string()
          .nullish()
          .describe('Text horizontal alignment: "left" | "center" | "right"'),
        verticalAlign: z
          .string()
          .nullish()
          .describe('Bound shape label vertical alignment: "top" | "middle" | "bottom"'),
        roundness: optionalSketchRoundnessSchema.describe('Rounded corners: true (default) or false for sharp corners'),
        startArrowhead: z
          .string()
          .nullish()
          .describe('Optional arrow start head: "arrow" | "bar" | "dot" | "triangle" | "none"'),
        endArrowhead: z
          .string()
          .nullish()
          .describe('Optional arrow end head: "arrow" | "bar" | "dot" | "triangle" | "none"'),
      })
    )
    .min(1)
    .max(MAX_TOTAL_SKETCH_ELEMENTS)
    .describe(
      `Freeform Excalidraw wireframe elements (up to ${MAX_AGENT_SKETCH_ELEMENTS} processed per call; use mode="append" for additional screens)`
    ),
});

const SKETCH_ELEMENT_INPUT_SCHEMA = z.object({
  type: z.string().default('rectangle'),
  x: optionalSketchNumberSchema.describe('Canvas X coordinate in pixels (default 80)'),
  y: optionalSketchNumberSchema.describe('Canvas Y coordinate in pixels (default 80)'),
  width: optionalSketchNumberSchema,
  height: optionalSketchNumberSchema,
  points: z
    .array(z.array(z.coerce.number()))
    .nullish()
    .describe('Optional relative [dx, dy] polyline points (2–24 pairs) for multi-segment line/arrow routing'),
  label: z.string().nullish(),
  text: z.string().nullish(),
  strokeColor: z.string().nullish(),
  textColor: z.string().nullish(),
  backgroundColor: z.string().nullish(),
  fillStyle: z.string().nullish(),
  strokeStyle: z.string().nullish(),
  strokeWidth: optionalSketchNumberSchema,
  roughness: optionalSketchNumberSchema,
  opacity: optionalSketchNumberSchema,
  fontSize: optionalSketchNumberSchema,
  fontFamily: optionalSketchFontFamilySchema,
  textAlign: z.string().nullish(),
  verticalAlign: z.string().nullish(),
  roundness: optionalSketchRoundnessSchema,
  startArrowhead: z.string().nullish(),
  endArrowhead: z.string().nullish(),
});

export const PATCH_SKETCH_ELEMENTS_PARAMETERS = z.object({
  label: z.string().default('局部精修线框').describe('Short version snapshot label describing this localized wireframe patch'),
  removeIds: z
    .array(z.string())
    .nullish()
    .describe('Element IDs from Active Sketch Element ID Index / Selected Sketch Elements to delete (automatically cleans up bound text children)'),
  update: z
    .array(
      z.object({
        id: z.string().describe('Target existing sketch element ID'),
        type: z.string().nullish(),
        x: optionalSketchNumberSchema,
        y: optionalSketchNumberSchema,
        width: optionalSketchNumberSchema,
        height: optionalSketchNumberSchema,
        points: z.array(z.array(z.coerce.number())).nullish(),
        label: z.string().nullish().describe('Updated text/label (pass "" to clear)'),
        text: z.string().nullish(),
        strokeColor: z.string().nullish(),
        textColor: z.string().nullish(),
        backgroundColor: z.string().nullish(),
        fillStyle: z.string().nullish(),
        strokeStyle: z.string().nullish(),
        strokeWidth: optionalSketchNumberSchema,
        roughness: optionalSketchNumberSchema,
        opacity: optionalSketchNumberSchema,
        fontSize: optionalSketchNumberSchema,
        fontFamily: optionalSketchFontFamilySchema,
        textAlign: z.string().nullish(),
        verticalAlign: z.string().nullish(),
        roundness: optionalSketchRoundnessSchema,
        startArrowhead: z.string().nullish(),
        endArrowhead: z.string().nullish(),
      })
    )
    .nullish()
    .describe('In-place property updates for specific existing sketch elements by ID'),
  add: z
    .array(SKETCH_ELEMENT_INPUT_SCHEMA)
    .nullish()
    .describe('New wireframe elements to add onto the canvas without overwriting existing unselected elements'),
  tidyFreedraw: z
    .boolean()
    .nullish()
    .describe('Set true to also geometrically normalize freehand (freedraw) Apple Pencil strokes into clean grid-aligned shapes'),
  syncedWithUpstream: z
    .boolean()
    .optional()
    .describe('Set true when this patch incorporates pending upstream Stage 1 (Idea) changes'),
});

export function buildGenerateWireframeSketchParameters(locale: UiLocale = 'zh') {
  const isEn = locale === 'en';
  return GENERATE_WIREFRAME_SKETCH_PARAMETERS.extend({
    label: z
      .string()
      .default(isEn ? 'Wireframe sketch' : '线框草图')
      .describe(
        isEn
          ? 'Short English label describing this wireframe'
          : 'Short Chinese label describing this wireframe'
      ),
  });
}

export function buildPatchSketchElementsParameters(locale: UiLocale = 'zh') {
  const isEn = locale === 'en';
  return PATCH_SKETCH_ELEMENTS_PARAMETERS.extend({
    label: z
      .string()
      .default(isEn ? 'Localized wireframe refinement' : '局部精修线框')
      .describe(
        isEn
          ? 'Short English version snapshot label describing this localized wireframe patch'
          : 'Short Chinese version snapshot label describing this localized wireframe patch'
      ),
  });
}

export interface PatchSketchElementUpdateItem extends AgentSketchInputElement {
  id: string;
}

export interface PatchSketchSceneResult {
  ok: boolean;
  error?: string;
  sceneJson: string;
  updatedCount: number;
  addedCount: number;
  removedCount: number;
  tidiedStrokeCount: number;
  semanticCount: number;
}

function resolveCanonicalSketchElementId(el: Record<string, unknown>, idx: number): string {
  return typeof el.id === 'string' && el.id.trim() ? el.id.trim() : `sk-idx-${idx}`;
}

/**
 * Formats an ID-addressable digest of live Stage 2 Excalidraw elements for the Agent prompt,
 * highlighting `selectedElementIds` when the user has box-selected a region for targeted editing.
 */
export function summarizeSketchElementsForAgent(
  sketchSceneJson: string | null | undefined,
  selectedElementIds?: ReadonlyArray<string>
): string {
  if (!sketchSceneJson) return '';
  const cleaned = sanitizeExcalidrawSceneJson(sketchSceneJson).json;
  let elements: unknown[] = [];
  try {
    const parsed = JSON.parse(cleaned) as { elements?: unknown[] };
    if (Array.isArray(parsed?.elements)) elements = parsed.elements;
  } catch {
    return '';
  }
  if (elements.length === 0) return '';

  const boundTextByContainer = new Map<string, string>();
  const containerIdByBoundTextId = new Map<string, string>();
  elements.forEach((raw) => {
    if (!raw || typeof raw !== 'object' || (raw as { isDeleted?: boolean }).isDeleted) return;
    const el = raw as Record<string, unknown>;
    if (String(el.type || '').toLowerCase() === 'text' && typeof el.containerId === 'string' && el.containerId) {
      const txt = String(el.originalText ?? el.text ?? '').replace(/\s+/g, ' ').trim();
      if (txt) boundTextByContainer.set(el.containerId, txt);
      if (typeof el.id === 'string' && el.id) {
        containerIdByBoundTextId.set(el.id, el.containerId);
      }
    }
  });

  const normalizedSelected = new Set<string>();
  for (const rawId of selectedElementIds || []) {
    const id = (rawId || '').trim();
    if (!id) continue;
    normalizedSelected.add(containerIdByBoundTextId.get(id) || id);
  }

  const selectedLines: string[] = [];
  const unselectedLines: string[] = [];

  elements.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object' || (raw as { isDeleted?: boolean }).isDeleted) return;
    const el = raw as Record<string, unknown>;
    const type = String(el.type || '').toLowerCase();
    if (type === 'text' && typeof el.containerId === 'string' && el.containerId) {
      return; // Folded into parent container
    }
    const id = resolveCanonicalSketchElementId(el, idx);
    const x = Math.round(Number(el.x) || 0);
    const y = Math.round(Number(el.y) || 0);
    const w = Math.round(Number(el.width) || 0);
    const h = Math.round(Number(el.height) || 0);
    const rawLabel =
      boundTextByContainer.get(id) ||
      (typeof el.label === 'string'
        ? el.label
        : el.label && typeof el.label === 'object'
          ? String((el.label as { text?: unknown }).text || '')
          : '') ||
      String(el.originalText ?? el.text ?? '');
    const label = rawLabel.replace(/\s+/g, ' ').trim().slice(0, 80);
    const stroke = typeof el.strokeColor === 'string' ? el.strokeColor : '';
    const bg =
      typeof el.backgroundColor === 'string' && el.backgroundColor !== 'transparent'
        ? ` fill=${el.backgroundColor}`
        : '';

    const summary = `[id="${id}"] ${type} @ (${x}, ${y}) ${w}×${h}${stroke ? ` stroke=${stroke}` : ''}${bg}${label ? ` label="${label}"` : ''}`;
    if (normalizedSelected.has(id)) {
      selectedLines.push(`- ${summary}`);
    } else {
      unselectedLines.push(`- ${summary}`);
    }
  });

  if (selectedLines.length === 0 && unselectedLines.length === 0) return '';

  const sections: string[] = [];
  if (selectedLines.length > 0) {
    sections.push(
      `SELECTED SKETCH ELEMENTS ON CANVAS (${selectedLines.length} selected — FOCUS LOCALIZED EDITS HERE via \`patch_sketch_elements\`; DO NOT wipe unselected elements):`,
      ...selectedLines
    );
    if (unselectedLines.length > 0) {
      sections.push(
        `Surrounding Unselected Elements (${unselectedLines.length} total, showing up to 60 for spatial context):`,
        ...unselectedLines.slice(0, 60)
      );
    }
  } else {
    sections.push(
      `Active Sketch Element ID Index (${unselectedLines.length} logical elements — use \`patch_sketch_elements\` with these IDs for localized updates/deletions/additions):`,
      ...unselectedLines.slice(0, 90)
    );
  }
  return sections.join('\n');
}

/**
 * Applies targeted `removeIds`, in-place `update` mutations, new `add` elements, and optional
 * `tidyFreedraw` normalization onto an existing Excalidraw scene without overwriting unselected elements.
 */
export function applyPatchSketchElements(opts: {
  existingSceneJson: string | null | undefined;
  templateSlug?: string | null;
  removeIds?: ReadonlyArray<string> | null;
  update?: ReadonlyArray<PatchSketchElementUpdateItem> | null;
  add?: ReadonlyArray<AgentSketchInputElement> | null;
  tidyFreedraw?: boolean | null;
  selectedElementIds?: ReadonlyArray<string>;
  now?: Date;
}): PatchSketchSceneResult {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const templateSlug = opts.templateSlug || 'wireframe-sketch';
  const preset = getWireframeTemplatePreset(templateSlug);

  let workingJson = sanitizeExcalidrawSceneJson(opts.existingSceneJson, now).json;
  let tidiedStrokeCount = 0;

  if (opts.tidyFreedraw) {
    const tidied = normalizeFreedrawSketchScene(workingJson, {
      selectedElementIds: opts.selectedElementIds,
      now,
    });
    if (tidied.changed) {
      workingJson = tidied.sceneJson;
      tidiedStrokeCount = tidied.normalizedStrokeCount;
    }
  }

  let parsedDoc: Record<string, unknown> = {};
  let rawElements: unknown[] = [];
  try {
    const cand = JSON.parse(workingJson) as unknown;
    if (cand && typeof cand === 'object' && !Array.isArray(cand)) {
      parsedDoc = cand as Record<string, unknown>;
      if (Array.isArray(parsedDoc.elements)) {
        rawElements = parsedDoc.elements;
      }
    }
  } catch {
    parsedDoc = {};
  }

  const liveElements: Array<Record<string, unknown>> = [];
  const existingTombstones: Array<Record<string, unknown>> = [];
  rawElements.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object') return;
    const copy: Record<string, unknown> = JSON.parse(JSON.stringify(raw));
    if (typeof copy.id !== 'string' || !copy.id.trim()) {
      copy.id = `sk-idx-${idx}`;
    }
    if ((copy as { isDeleted?: boolean }).isDeleted) {
      existingTombstones.push(copy);
      return;
    }
    liveElements.push(copy);
  });

  const removeSet = new Set(
    (opts.removeIds || []).map((id) => (id || '').trim()).filter(Boolean)
  );
  // Cascade remove bound text children whose parent container is removed
  if (removeSet.size > 0) {
    for (const el of liveElements) {
      if (
        String(el.type || '').toLowerCase() === 'text' &&
        typeof el.containerId === 'string' &&
        removeSet.has(el.containerId) &&
        typeof el.id === 'string'
      ) {
        removeSet.add(el.id);
      }
    }
  }

  let nonceStep = 1;
  const nextNonce = () => ((nowMs + (nonceStep++) * 7919) % 2_000_000_000) + 1;
  const makeTombstone = (el: Record<string, unknown>): Record<string, unknown> => {
    const prevVersion =
      typeof el.version === 'number' && Number.isFinite(el.version)
        ? Math.max(1, Math.trunc(el.version))
        : 1;
    return {
      ...el,
      isDeleted: true,
      version: prevVersion + 1,
      versionNonce: nextNonce(),
      updated: nowMs,
    };
  };

  let removedCount = 0;
  const surviving: Array<Record<string, unknown>> = [];
  const newTombstones: Array<Record<string, unknown>> = [];
  for (const el of liveElements) {
    const id = String(el.id);
    if (removeSet.has(id)) {
      // Only count logical elements toward removedCount (exclude cascaded bound text children)
      if (!(String(el.type || '').toLowerCase() === 'text' && typeof el.containerId === 'string' && removeSet.has(el.containerId))) {
        removedCount += 1;
      }
      newTombstones.push(makeTombstone(el));
      continue;
    }
    if (Array.isArray(el.boundElements) && removeSet.size > 0) {
      el.boundElements = (el.boundElements as Array<{ id?: string; type?: string }>).filter(
        (b) => !(b && typeof b.id === 'string' && removeSet.has(b.id))
      );
    }
    surviving.push(el);
  }

  const byId = new Map<string, Record<string, unknown>>();
  const boundTextChildByContainer = new Map<string, Record<string, unknown>>();
  for (const el of surviving) {
    const id = String(el.id);
    byId.set(id, el);
    if (
      String(el.type || '').toLowerCase() === 'text' &&
      typeof el.containerId === 'string' &&
      el.containerId
    ) {
      boundTextChildByContainer.set(el.containerId, el);
    }
  }

  let updatedCount = 0;
  const bumpElement = (el: Record<string, unknown>) => {
    if (typeof el.versionNonce === 'number') {
      el.version = (typeof el.version === 'number' && Number.isFinite(el.version) ? Math.max(1, Math.trunc(el.version)) : 1) + 1;
      el.versionNonce = nextNonce();
      el.updated = nowMs;
    }
  };

  for (const patch of opts.update || []) {
    const targetId = (patch?.id || '').trim();
    if (!targetId) continue;
    const target = byId.get(targetId);
    if (!target) continue;

    let touched = false;
    const curType = String(target.type || '').toLowerCase();

    if (patch.type && patch.type.trim()) {
      const t = patch.type.trim().toLowerCase();
      if (['rectangle', 'ellipse', 'diamond', 'arrow', 'line', 'text'].includes(t) && t !== curType) {
        target.type = t;
        touched = true;
      }
    }
    const nx = toFiniteNumber(patch.x);
    if (nx !== null) {
      target.x = clampCoord(nx);
      touched = true;
    }
    const ny = toFiniteNumber(patch.y);
    if (ny !== null) {
      target.y = clampCoord(ny);
      touched = true;
    }
    const nw = toFiniteNumber(patch.width);
    if (nw !== null && nw > 0) {
      target.width = Math.max(4, Math.round(nw));
      touched = true;
    }
    const nh = toFiniteNumber(patch.height);
    if (nh !== null && nh > 0) {
      target.height = Math.max(4, Math.round(nh));
      touched = true;
    }
    if (patch.strokeColor?.trim()) {
      target.strokeColor = patch.strokeColor.trim();
      touched = true;
    }
    if (patch.backgroundColor?.trim()) {
      target.backgroundColor = patch.backgroundColor.trim();
      touched = true;
    }
    if (patch.fillStyle) {
      const pf = normalizeSketchFillStyle(patch.fillStyle);
      if (pf.value) {
        target.fillStyle = pf.value;
        if (pf.isNone) target.backgroundColor = 'transparent';
        touched = true;
      }
    }
    if (patch.strokeStyle) {
      target.strokeStyle = normalizeSketchStrokeStyle(patch.strokeStyle, 'solid');
      touched = true;
    }
    const nsw = toFiniteNumber(patch.strokeWidth);
    if (nsw !== null && nsw > 0) {
      target.strokeWidth = Math.max(1, Math.min(4, Math.round(nsw * 2) / 2));
      touched = true;
    }
    const nr = toFiniteNumber(patch.roughness);
    if (nr !== null) {
      target.roughness = Math.max(0, Math.min(2, Math.round(nr)));
      touched = true;
    }
    const nop = normalizeSketchOpacity(patch.opacity);
    if (nop !== undefined) {
      target.opacity = nop;
      touched = true;
    }
    if (patch.roundness !== undefined && patch.roundness !== null) {
      const wantsRound = patch.roundness !== false && patch.roundness !== 0;
      target.roundness = wantsRound ? { type: 3 } : null;
      touched = true;
    }
    if (Array.isArray(patch.points) && patch.points.length >= 2) {
      const lin = normalizeLinearPoints(
        patch.points,
        Number(target.x) || 0,
        Number(target.y) || 0,
        Number(target.width) || 80,
        Number(target.height) || 0
      );
      target.x = lin.x;
      target.y = lin.y;
      target.points = lin.points;
      target.width = lin.width;
      target.height = lin.height;
      touched = true;
    }
    if (patch.startArrowhead !== undefined) {
      const ah = normalizeSketchArrowhead(patch.startArrowhead);
      if (ah !== undefined) {
        target.startArrowhead = ah;
        touched = true;
      }
    }
    if (patch.endArrowhead !== undefined) {
      const ah = normalizeSketchArrowhead(patch.endArrowhead);
      if (ah !== undefined) {
        target.endArrowhead = ah;
        touched = true;
      }
    }

    const syncHydratedBoundTextLayout = (
      container: Record<string, unknown>,
      boundChild: Record<string, unknown>
    ) => {
      const cx = Number(container.x) || 0;
      const cy = Number(container.y) || 0;
      const cw = Math.max(16, Number(container.width) || 120);
      const ch = Math.max(16, Number(container.height) || 44);
      const txt = String(boundChild.originalText ?? boundChild.text ?? '');
      const fontSize = Math.max(10, Number(boundChild.fontSize) || 16);
      const lineHeight =
        typeof boundChild.lineHeight === 'number' && boundChild.lineHeight > 0
          ? boundChild.lineHeight
          : 1.25;
      const pad = 5;
      const maxInnerW = Math.max(12, cw - pad * 2);
      const rawLines = (txt || ' ').split('\n');
      let maxLinePx = 12;
      let totalWrappedLines = 0;
      for (const rawLine of rawLines) {
        let linePx = 0;
        for (let ci = 0; ci < rawLine.length; ci += 1) {
          linePx += rawLine.charCodeAt(ci) > 0x02ff ? fontSize * 1.0 : fontSize * 0.58;
        }
        linePx = Math.max(12, linePx);
        if (linePx > maxLinePx) maxLinePx = linePx;
        totalWrappedLines += Math.max(1, Math.ceil(linePx / maxInnerW));
      }
      const estW = Math.min(maxInnerW, Math.max(12, Math.ceil(maxLinePx)));
      const estH = Math.max(
        Math.round(fontSize * lineHeight),
        Math.round(totalWrappedLines * fontSize * lineHeight)
      );
      const hAlign = String(boundChild.textAlign || 'center').toLowerCase();
      const vAlign = String(boundChild.verticalAlign || 'middle').toLowerCase();
      boundChild.x =
        hAlign === 'left'
          ? cx + pad
          : hAlign === 'right'
            ? cx + cw - pad - estW
            : cx + Math.round((cw - estW) / 2);
      boundChild.y =
        vAlign === 'top'
          ? cy + pad
          : vAlign === 'bottom'
            ? cy + ch - pad - estH
            : cy + Math.round((ch - estH) / 2);
      boundChild.width = estW;
      boundChild.height = estH;
      bumpElement(boundChild);
    };

    const containerGeometryChanged =
      nx !== null || ny !== null || (nw !== null && nw > 0) || (nh !== null && nh > 0);
    let boundChildLayoutNeedsSync = false;

    const incomingRawText =
      patch.label !== undefined && patch.label !== null
        ? patch.label
        : patch.text !== undefined && patch.text !== null
          ? patch.text
          : undefined;

    if (incomingRawText !== undefined) {
      const cleanLabel = incomingRawText.trim() ? sanitizeSketchLabel(incomingRawText.trim(), now) : '';
      if (String(target.type || '').toLowerCase() === 'text') {
        target.text = cleanLabel;
        if ('originalText' in target || typeof target.versionNonce === 'number') {
          target.originalText = cleanLabel;
          target.rawText = cleanLabel;
        }
        if (patch.textColor?.trim()) target.strokeColor = patch.textColor.trim();
        const fs = toFiniteNumber(patch.fontSize);
        if (fs !== null && fs >= 10 && fs <= 64) target.fontSize = Math.round(fs);
        const ff = normalizeSketchFontFamily(patch.fontFamily);
        if (ff !== undefined) target.fontFamily = ff;
        const ta = normalizeSketchTextAlign(patch.textAlign);
        if (ta !== undefined) target.textAlign = ta;
        touched = true;
      } else {
        const boundChild = boundTextChildByContainer.get(targetId);
        if (boundChild) {
          if (!cleanLabel) {
            const childId = String(boundChild.id);
            const idxInSurv = surviving.indexOf(boundChild);
            if (idxInSurv >= 0) surviving.splice(idxInSurv, 1);
            newTombstones.push(makeTombstone(boundChild));
            boundTextChildByContainer.delete(targetId);
            if (Array.isArray(target.boundElements)) {
              target.boundElements = (target.boundElements as Array<{ id?: string }>).filter(
                (b) => b?.id !== childId
              );
            }
          } else {
            boundChild.text = cleanLabel;
            boundChild.originalText = cleanLabel;
            boundChild.rawText = cleanLabel;
            if (patch.textColor?.trim()) boundChild.strokeColor = patch.textColor.trim();
            const fs = toFiniteNumber(patch.fontSize);
            if (fs !== null && fs >= 10 && fs <= 64) boundChild.fontSize = Math.round(fs);
            const ff = normalizeSketchFontFamily(patch.fontFamily);
            if (ff !== undefined) boundChild.fontFamily = ff;
            const ta = normalizeSketchTextAlign(patch.textAlign);
            if (ta !== undefined) boundChild.textAlign = ta;
            const va = normalizeSketchVerticalAlign(patch.verticalAlign);
            if (va !== undefined) boundChild.verticalAlign = va;
            boundChildLayoutNeedsSync = true;
          }
          touched = true;
        } else if (cleanLabel) {
          const labelObj: Record<string, unknown> = { text: cleanLabel };
          if (patch.textColor?.trim()) labelObj.strokeColor = patch.textColor.trim();
          const fs = toFiniteNumber(patch.fontSize);
          if (fs !== null && fs >= 10 && fs <= 64) labelObj.fontSize = Math.round(fs);
          const ff = normalizeSketchFontFamily(patch.fontFamily);
          if (ff !== undefined) labelObj.fontFamily = ff;
          const ta = normalizeSketchTextAlign(patch.textAlign);
          if (ta !== undefined) labelObj.textAlign = ta;
          const va = normalizeSketchVerticalAlign(patch.verticalAlign);
          if (va !== undefined) labelObj.verticalAlign = va;
          target.label = labelObj;
          // Demote newly-labeled container to raw skeleton while preserving `target.id`
          // so `hydrateSketchElements` cleanly builds `${id}__label` bound text metrics on render.
          delete target.versionNonce;
          touched = true;
        } else if (target.label) {
          delete target.label;
          touched = true;
        }
      }
    } else if (String(target.type || '').toLowerCase() === 'text') {
      if (patch.textColor?.trim()) {
        target.strokeColor = patch.textColor.trim();
        touched = true;
      }
      const fs = toFiniteNumber(patch.fontSize);
      if (fs !== null && fs >= 10 && fs <= 64) {
        target.fontSize = Math.round(fs);
        touched = true;
      }
      const ff = normalizeSketchFontFamily(patch.fontFamily);
      if (ff !== undefined) {
        target.fontFamily = ff;
        touched = true;
      }
      const ta = normalizeSketchTextAlign(patch.textAlign);
      if (ta !== undefined) {
        target.textAlign = ta;
        touched = true;
      }
    } else {
      const boundChild = boundTextChildByContainer.get(targetId);
      if (boundChild) {
        if (patch.textColor?.trim()) {
          boundChild.strokeColor = patch.textColor.trim();
          boundChildLayoutNeedsSync = true;
          touched = true;
        }
        const fs = toFiniteNumber(patch.fontSize);
        if (fs !== null && fs >= 10 && fs <= 64) {
          boundChild.fontSize = Math.round(fs);
          boundChildLayoutNeedsSync = true;
          touched = true;
        }
        const ff = normalizeSketchFontFamily(patch.fontFamily);
        if (ff !== undefined) {
          boundChild.fontFamily = ff;
          boundChildLayoutNeedsSync = true;
          touched = true;
        }
        const ta = normalizeSketchTextAlign(patch.textAlign);
        if (ta !== undefined) {
          boundChild.textAlign = ta;
          boundChildLayoutNeedsSync = true;
          touched = true;
        }
        const va = normalizeSketchVerticalAlign(patch.verticalAlign);
        if (va !== undefined) {
          boundChild.verticalAlign = va;
          boundChildLayoutNeedsSync = true;
          touched = true;
        }
      }
    }

    const activeBoundAfter = boundTextChildByContainer.get(targetId);
    if (activeBoundAfter && (containerGeometryChanged || boundChildLayoutNeedsSync)) {
      syncHydratedBoundTextLayout(target, activeBoundAfter);
    }

    if (touched) {
      bumpElement(target);
      updatedCount += 1;
    }
  }

  let addedCount = 0;
  if (Array.isArray(opts.add) && opts.add.length > 0) {
    const remainingBudget = Math.max(0, MAX_TOTAL_SKETCH_ELEMENTS - surviving.length);
    if (remainingBudget > 0) {
      const normalizedAdd = normalizeAgentSketchElements(
        [...opts.add],
        templateSlug,
        now,
        Math.min(MAX_AGENT_SKETCH_ELEMENTS, remainingBudget)
      );
      addedCount = normalizedAdd.length;
      surviving.push(...normalizedAdd);
    }
  }

  const totalOps = removedCount + updatedCount + addedCount + tidiedStrokeCount;
  if (totalOps === 0) {
    return {
      ok: false,
      error:
        'No matching sketch elements were updated, added, removed, or tidied. Check element IDs in Active Sketch Element ID Index and supply valid removeIds, update, add, or tidyFreedraw=true.',
      sceneJson: workingJson,
      updatedCount: 0,
      addedCount: 0,
      removedCount: 0,
      tidiedStrokeCount: 0,
      semanticCount: countSemanticSketchElementsFromArray(surviving),
    };
  }

  const appState =
    parsedDoc.appState && typeof parsedDoc.appState === 'object'
      ? { ...preset.canvasAppState, ...(parsedDoc.appState as Record<string, unknown>) }
      : { ...preset.canvasAppState };
  const files =
    parsedDoc.files && typeof parsedDoc.files === 'object'
      ? (parsedDoc.files as Record<string, unknown>)
      : {};

  const sceneJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'hidesign-agent-patch',
    elements: [...surviving, ...existingTombstones, ...newTombstones],
    appState,
    files,
  });

  return {
    ok: true,
    sceneJson,
    updatedCount,
    addedCount,
    removedCount,
    tidiedStrokeCount,
    semanticCount: countSemanticSketchElementsFromArray(surviving),
  };
}

export interface AgentCreateDesignSystemInput {
  name: string;
  slugHint?: string | null;
  category?: string | null;
  description?: string | null;
  styleMood?: string | null;
  accentColor?: string | null;
  bgColor?: string | null;
  surfaceColor?: string | null;
  inkColor?: string | null;
  mutedColor?: string | null;
  borderColor?: string | null;
  accentOnColor?: string | null;
  radiusPx?: number | null;
  fontDisplay?: string | null;
  fontBody?: string | null;
  fontMono?: string | null;
  designMd?: string | null;
  linkedResources?: DesignSystemLinkedResources | null;
  applyToProject?: boolean | null;
  locale?: UiLocale;
}

export interface AgentUpdateDesignSystemInput {
  slug: string;
  name?: string | null;
  category?: string | null;
  description?: string | null;
  styleMood?: string | null;
  accentColor?: string | null;
  bgColor?: string | null;
  surfaceColor?: string | null;
  inkColor?: string | null;
  mutedColor?: string | null;
  borderColor?: string | null;
  accentOnColor?: string | null;
  radiusPx?: number | null;
  fontDisplay?: string | null;
  fontBody?: string | null;
  fontMono?: string | null;
  designMd?: string | null;
  linkedResources?: DesignSystemLinkedResources | null;
  applyToProject?: boolean | null;
}

export async function executeCreateDesignSystemTool(
  project: ProjectRecord,
  input: AgentCreateDesignSystemInput,
  callbacks: {
    emit: (event: AgentStreamEvent) => void;
    actionsTaken: string[];
    onCatalogUpdated?: (catalog: AssetCatalog, created: DesignSystemCatalogItem) => void;
    workspaceResources?: readonly WorkspaceResourceRecord[];
    workspaceBrandKits?: readonly WorkspaceBrandKitRecord[];
  }
): Promise<
  | {
      ok: true;
      slug: string;
      name: string;
      swatch: DesignSystemCatalogItem['swatch'];
      linkedResources?: DesignSystemLinkedResources;
      appliedToProject: boolean;
      activeDesignSystemSlug: string;
      mountedResourceContracts?: string;
      appliedDesignSystemTokensCss?: string;
      warnings?: string[];
    }
  | { ok: false; error: string }
> {
  const cleanName = (input.name || '').trim().slice(0, 48);
  if (!cleanName) {
    return { ok: false, error: 'Design system name is required.' };
  }
  const cleanDescription =
    (input.description || '').trim().slice(0, 240) ||
    (input.locale === 'en' ? `${cleanName} visual design system` : `${cleanName} 视觉设计规范`);
  const normalizedMood = normalizeDesignSystemStyleMood(input.styleMood) || 'minimal';

  const [poolResources, poolBrandKits] =
    input.linkedResources &&
    (!callbacks.workspaceResources || !callbacks.workspaceBrandKits)
      ? await Promise.all([
          callbacks.workspaceResources
            ? Promise.resolve(callbacks.workspaceResources)
            : listWorkspaceResources({
                workspaceId: project.workspaceId || 'ws-demo',
                projectId: project.id,
              }).catch(() => [] as WorkspaceResourceRecord[]),
          callbacks.workspaceBrandKits
            ? Promise.resolve(callbacks.workspaceBrandKits)
            : listWorkspaceBrandKits(project.workspaceId || 'ws-demo').catch(
                () => [] as WorkspaceBrandKitRecord[]
              ),
        ])
      : [callbacks.workspaceResources || [], callbacks.workspaceBrandKits || []];

  const syncedLinks = resolveAndSyncDesignSystemLinkedResources({
    linkedResources: input.linkedResources ?? undefined,
    fontDisplay: input.fontDisplay ?? undefined,
    fontBody: input.fontBody ?? undefined,
    fontMono: input.fontMono ?? undefined,
    resources: poolResources,
    brandKits: poolBrandKits,
    projectId: project.id,
  });

  let created: DesignSystemCatalogItem;
  try {
    created = await createCustomDesignSystem(
      {
        name: cleanName,
        slugHint: input.slugHint ?? undefined,
        category: input.category ?? undefined,
        description: cleanDescription,
        source: {
          type: 'ai',
          syncedAt: new Date().toISOString(),
        },
        styleMood: normalizedMood,
        accentColor: input.accentColor ?? '',
        bgColor: input.bgColor ?? undefined,
        surfaceColor: input.surfaceColor ?? undefined,
        inkColor: input.inkColor ?? undefined,
        mutedColor: input.mutedColor ?? undefined,
        borderColor: input.borderColor ?? undefined,
        accentOnColor: input.accentOnColor ?? undefined,
        radiusPx: typeof input.radiusPx === 'number' ? input.radiusPx : undefined,
        fontDisplay: syncedLinks.fontDisplay,
        fontBody: syncedLinks.fontBody,
        fontMono: syncedLinks.fontMono,
        designMd: input.designMd ?? undefined,
        ...(syncedLinks.linkedResources ? { linkedResources: syncedLinks.linkedResources } : {}),
        skipLlmEnrichment: true,
        locale: input.locale,
      },
      project.workspaceId
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const shouldApply = input.applyToProject !== false;
  if (shouldApply) {
    if (project.productGraph.designSystemSlug !== created.slug) {
      project.stageSync = prepareStageSyncBeforeDesignSystemMutation(project, created.slug);
    }
    project.productGraph.designSystemSlug = created.slug;
    project.productGraph.designSystemLocked = true;
    project.productGraph.tweaks = {
      densityScale: project.productGraph.tweaks.densityScale,
      fontMood: 'design-system',
      darkMode: false,
      themePolarity: 'auto',
    };
    if (syncedLinks.resolvedResources.length > 0) {
      pinResourcesIntoProjectLock(project, syncedLinks.resolvedResources);
    }
    callbacks.actionsTaken.push(`新建并应用视觉设计规范「${created.name}」`);
  } else {
    callbacks.actionsTaken.push(`新建视觉设计规范「${created.name}」（已加入第 04 步可选列表）`);
  }

  const latestCatalog = await loadAssetCatalog(project.workspaceId).catch(() => null);
  if (latestCatalog) {
    callbacks.onCatalogUpdated?.(latestCatalog, created);
    callbacks.emit({
      type: 'catalog_update',
      catalog: latestCatalog,
      designSystem: created,
      action: 'created',
    });
  }
  if (shouldApply) {
    callbacks.emit({ type: 'project_update', project });
  }

  let mountedResourceContracts: string | undefined;
  let appliedDesignSystemTokensCss: string | undefined;
  if (shouldApply) {
    const builtContracts = buildProgressiveResourceAgentPrompt({
      project,
      stage: 'idea',
      resources: poolResources,
      brandKits: poolBrandKits,
      activeDesignSystem: created,
    });
    const combinedContracts = [builtContracts.tier1Prompt, builtContracts.reviewChecklistPrompt]
      .filter(Boolean)
      .join('\n\n');
    if (combinedContracts) mountedResourceContracts = combinedContracts;
    const bundle = await loadDesignSystemBundle(created.slug, project.workspaceId).catch(() => null);
    if (bundle?.tokensCss) {
      appliedDesignSystemTokensCss = distillTokensCssForPrompt(bundle.tokensCss, 2400);
    }
  }

  return {
    ok: true,
    slug: created.slug,
    name: created.name,
    swatch: created.swatch,
    ...(created.linkedResources ? { linkedResources: created.linkedResources } : {}),
    appliedToProject: shouldApply,
    activeDesignSystemSlug: project.productGraph.designSystemSlug,
    ...(mountedResourceContracts ? { mountedResourceContracts } : {}),
    ...(appliedDesignSystemTokensCss ? { appliedDesignSystemTokensCss } : {}),
    ...(syncedLinks.warnings.length > 0 ? { warnings: syncedLinks.warnings } : {}),
  };
}

export async function executeUpdateDesignSystemTool(
  project: ProjectRecord,
  input: AgentUpdateDesignSystemInput,
  callbacks: {
    emit: (event: AgentStreamEvent) => void;
    actionsTaken: string[];
    onCatalogUpdated?: (catalog: AssetCatalog, updated: DesignSystemCatalogItem) => void;
    workspaceResources?: readonly WorkspaceResourceRecord[];
    workspaceBrandKits?: readonly WorkspaceBrandKitRecord[];
  }
): Promise<
  | {
      ok: true;
      slug: string;
      name: string;
      swatch: DesignSystemCatalogItem['swatch'];
      linkedResources?: DesignSystemLinkedResources;
      appliedToProject: boolean;
      activeDesignSystemSlug: string;
      mountedResourceContracts?: string;
      appliedDesignSystemTokensCss?: string;
      warnings?: string[];
    }
  | { ok: false; error: string }
> {
  let targetSlug = (input.slug || '').trim();
  if (!targetSlug) {
    return { ok: false, error: 'Target custom design system slug is required.' };
  }
  const existingCatalog = await loadAssetCatalog(project.workspaceId).catch(() => null);
  if (existingCatalog) {
    const cleaned = targetSlug.toLowerCase();
    const matched =
      existingCatalog.designSystems.find((d) => d.slug.toLowerCase() === cleaned) ||
      existingCatalog.designSystems.find((d) => d.name.trim().toLowerCase() === cleaned);
    if (matched) {
      if (!matched.isCustom) {
        return {
          ok: false,
          error: `Design system "${matched.slug}" (${matched.name}) is built-in and read-only. Call create_design_system to create a new custom visual design system instead.`,
        };
      }
      if (matched.officialLocked) {
        return {
          ok: false,
          error: `Design system "${matched.slug}" (${matched.name}) is Official Locked and protected from in-place edits. Call create_design_system to create a new custom project variant instead.`,
        };
      }
      targetSlug = matched.slug;
    }
  }

  const [poolResources, poolBrandKits] =
    input.linkedResources &&
    (!callbacks.workspaceResources || !callbacks.workspaceBrandKits)
      ? await Promise.all([
          callbacks.workspaceResources
            ? Promise.resolve(callbacks.workspaceResources)
            : listWorkspaceResources({
                workspaceId: project.workspaceId || 'ws-demo',
                projectId: project.id,
              }).catch(() => [] as WorkspaceResourceRecord[]),
          callbacks.workspaceBrandKits
            ? Promise.resolve(callbacks.workspaceBrandKits)
            : listWorkspaceBrandKits(project.workspaceId || 'ws-demo').catch(
                () => [] as WorkspaceBrandKitRecord[]
              ),
        ])
      : [callbacks.workspaceResources || [], callbacks.workspaceBrandKits || []];

  const syncedLinks =
    input.linkedResources !== undefined
      ? resolveAndSyncDesignSystemLinkedResources({
          linkedResources: input.linkedResources ?? undefined,
          fontDisplay: input.fontDisplay ?? undefined,
          fontBody: input.fontBody ?? undefined,
          fontMono: input.fontMono ?? undefined,
          resources: poolResources,
          brandKits: poolBrandKits,
          projectId: project.id,
        })
      : {
          linkedResources: undefined,
          fontDisplay: input.fontDisplay ?? undefined,
          fontBody: input.fontBody ?? undefined,
          fontMono: input.fontMono ?? undefined,
          resolvedResources: [] as WorkspaceResourceRecord[],
          warnings: [] as string[],
        };

  const normalizedMood = normalizeDesignSystemStyleMood(input.styleMood);
  const hasTokenPatch = Boolean(
    input.accentColor ||
      input.bgColor ||
      input.surfaceColor ||
      input.inkColor ||
      input.mutedColor ||
      input.borderColor ||
      input.accentOnColor ||
      typeof input.radiusPx === 'number' ||
      normalizedMood ||
      syncedLinks.fontDisplay ||
      syncedLinks.fontBody ||
      syncedLinks.fontMono
  );

  let updated: DesignSystemCatalogItem;
  try {
    updated = await updateCustomDesignSystem(
      {
        slug: targetSlug,
        name: input.name ?? undefined,
        category: input.category ?? undefined,
        description: input.description ?? undefined,
        styleMood: normalizedMood,
        accentColor: input.accentColor ?? undefined,
        bgColor: input.bgColor ?? undefined,
        surfaceColor: input.surfaceColor ?? undefined,
        inkColor: input.inkColor ?? undefined,
        mutedColor: input.mutedColor ?? undefined,
        borderColor: input.borderColor ?? undefined,
        accentOnColor: input.accentOnColor ?? undefined,
        radiusPx: typeof input.radiusPx === 'number' ? input.radiusPx : undefined,
        fontDisplay: syncedLinks.fontDisplay,
        fontBody: syncedLinks.fontBody,
        fontMono: syncedLinks.fontMono,
        designMd: input.designMd ?? undefined,
        ...(input.linkedResources !== undefined
          ? { linkedResources: syncedLinks.linkedResources ?? null }
          : {}),
      },
      project.workspaceId
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const hint = rawMsg.includes('not found')
      ? ' (Only workspace custom design systems can be edited; to customize a built-in design system, call create_design_system instead.)'
      : '';
    return {
      ok: false,
      error: `${rawMsg}${hint}`,
    };
  }

  let appliedNow = false;
  let projectMutated = false;
  if (input.applyToProject === true && project.productGraph.designSystemSlug !== updated.slug) {
    project.stageSync = prepareStageSyncBeforeDesignSystemMutation(project, updated.slug);
    project.productGraph.designSystemSlug = updated.slug;
    project.productGraph.designSystemLocked = true;
    project.productGraph.tweaks = {
      densityScale: project.productGraph.tweaks.densityScale,
      fontMood: 'design-system',
      darkMode: false,
      themePolarity: 'auto',
    };
    appliedNow = true;
    projectMutated = true;
  } else if (hasTokenPatch) {
    const nextSync = prepareStageSyncBeforeCustomDesignSystemEdit(project, updated.slug);
    if (nextSync !== project.stageSync) {
      project.stageSync = nextSync;
      projectMutated = true;
    }
    if (
      project.productGraph.designSystemSlug.trim().toLowerCase() === updated.slug.toLowerCase()
    ) {
      // Clear conflicting manual tweaks overrides when updating the active custom design system's tokens
      const t = project.productGraph.tweaks;
      if (
        t.accentColor !== undefined ||
        t.radiusPx !== undefined ||
        t.fontMood !== 'design-system' ||
        t.darkMode !== false ||
        (t.themePolarity !== undefined && t.themePolarity !== 'auto')
      ) {
        project.productGraph.tweaks = {
          densityScale: t.densityScale,
          fontMood: 'design-system',
          darkMode: false,
          themePolarity: 'auto',
        };
        projectMutated = true;
      }
    }
  }

  if (
    syncedLinks.resolvedResources.length > 0 &&
    project.productGraph.designSystemSlug.trim().toLowerCase() === updated.slug.toLowerCase()
  ) {
    pinResourcesIntoProjectLock(project, syncedLinks.resolvedResources);
    projectMutated = true;
  }

  callbacks.actionsTaken.push(
    appliedNow
      ? `更新并应用自定义视觉规范「${updated.name}」`
      : `更新自定义视觉规范「${updated.name}」`
  );

  const latestCatalog = await loadAssetCatalog(project.workspaceId).catch(() => null);
  if (latestCatalog) {
    callbacks.onCatalogUpdated?.(latestCatalog, updated);
    callbacks.emit({
      type: 'catalog_update',
      catalog: latestCatalog,
      designSystem: updated,
      action: 'updated',
    });
  }
  if (projectMutated) {
    callbacks.emit({ type: 'project_update', project });
  }

  const isAppliedToActiveProject =
    project.productGraph.designSystemSlug.trim().toLowerCase() === updated.slug.toLowerCase();
  let mountedResourceContracts: string | undefined;
  let appliedDesignSystemTokensCss: string | undefined;
  if (isAppliedToActiveProject) {
    const builtContracts = buildProgressiveResourceAgentPrompt({
      project,
      stage: 'idea',
      resources: poolResources,
      brandKits: poolBrandKits,
      activeDesignSystem: updated,
    });
    const combinedContracts = [builtContracts.tier1Prompt, builtContracts.reviewChecklistPrompt]
      .filter(Boolean)
      .join('\n\n');
    if (combinedContracts) mountedResourceContracts = combinedContracts;
    const bundle = await loadDesignSystemBundle(updated.slug, project.workspaceId).catch(() => null);
    if (bundle?.tokensCss) {
      appliedDesignSystemTokensCss = distillTokensCssForPrompt(bundle.tokensCss, 2400);
    }
  }

  return {
    ok: true,
    slug: updated.slug,
    name: updated.name,
    swatch: updated.swatch,
    ...(updated.linkedResources ? { linkedResources: updated.linkedResources } : {}),
    appliedToProject: isAppliedToActiveProject,
    activeDesignSystemSlug: project.productGraph.designSystemSlug,
    ...(mountedResourceContracts ? { mountedResourceContracts } : {}),
    ...(appliedDesignSystemTokensCss ? { appliedDesignSystemTokensCss } : {}),
    ...(syncedLinks.warnings.length > 0 ? { warnings: syncedLinks.warnings } : {}),
  };
}

export interface AgentExtractWebsiteDesignSystemInput {
  url: string;
  name?: string | null;
  category?: string | null;
  saveAsBrandKit?: boolean | null;
  applyToProject?: boolean | null;
  locale?: UiLocale;
}

export async function executeExtractDesignSystemFromUrlTool(
  project: ProjectRecord,
  input: AgentExtractWebsiteDesignSystemInput,
  callbacks: {
    emit: (event: AgentStreamEvent) => void;
    actionsTaken: string[];
    onCatalogUpdated?: (catalog: AssetCatalog, created: DesignSystemCatalogItem) => void;
    onResourcesCreated?: (payload: {
      resources: WorkspaceResourceRecord[];
      brandKit?: WorkspaceBrandKitRecord;
    }) => void;
    workspaceResources?: readonly WorkspaceResourceRecord[];
    workspaceBrandKits?: readonly WorkspaceBrandKitRecord[];
  }
): Promise<
  | {
      ok: true;
      slug: string;
      name: string;
      category: string;
      swatch: DesignSystemCatalogItem['swatch'];
      sourceUrl: string;
      stylesheetsAnalyzed: number;
      cssVarsFound: number;
      appliedToProject: boolean;
      activeDesignSystemSlug: string;
      createdBrandKitId?: string;
      createdResourceUris?: string[];
      mountedResourceContracts?: string;
      appliedDesignSystemTokensCss?: string;
    }
  | { ok: false; error: string }
> {
  const rawUrl = (input.url || '').trim();
  if (!rawUrl) {
    return { ok: false, error: 'Website URL is required.' };
  }

  let extracted: Awaited<ReturnType<typeof extractDesignSystemFromWebsite>>;
  try {
    extracted = await extractDesignSystemFromWebsite(
      {
        url: rawUrl,
        name: input.name?.trim() || undefined,
        category: input.category?.trim() || undefined,
        previewOnly: false,
        useAiEnhancement: false,
        saveAsBrandKit: Boolean(input.saveAsBrandKit),
        locale: input.locale,
      },
      project.workspaceId
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const created = extracted.designSystem;
  if (!created) {
    return { ok: false, error: 'Failed to persist extracted design system.' };
  }

  const createdResources = extracted.createdResources || [];
  const createdBrandKit = extracted.createdBrandKit;
  const didCreateResources = Boolean(createdBrandKit || createdResources.length > 0);
  if (didCreateResources) {
    callbacks.onResourcesCreated?.({
      resources: createdResources,
      brandKit: createdBrandKit,
    });
  }

  const shouldApply = input.applyToProject !== false;
  if (shouldApply) {
    if (project.productGraph.designSystemSlug !== created.slug) {
      project.stageSync = prepareStageSyncBeforeDesignSystemMutation(project, created.slug);
    }
    project.productGraph.designSystemSlug = created.slug;
    project.productGraph.designSystemLocked = true;
    project.productGraph.tweaks = {
      densityScale: project.productGraph.tweaks.densityScale,
      fontMood: 'design-system',
      darkMode: false,
      themePolarity: 'auto',
    };
    if (createdBrandKit) {
      project.productGraph.brandKitId = createdBrandKit.id;
    }
    if (createdResources.length > 0) {
      pinResourcesIntoProjectLock(project, createdResources);
    }
    callbacks.actionsTaken.push(
      createdBrandKit
        ? `从网址 ${extracted.evidence.hostname} 提炼并挂载品牌套装与设计规范「${created.name}」`
        : `从网址 ${extracted.evidence.hostname} 提炼并应用设计规范「${created.name}」`
    );
  } else {
    callbacks.actionsTaken.push(
      `从网址 ${extracted.evidence.hostname} 提炼设计规范「${created.name}」（已加入第 04 步可选列表）`
    );
  }

  const latestCatalog = extracted.catalog || (await loadAssetCatalog(project.workspaceId).catch(() => null));
  if (latestCatalog) {
    callbacks.onCatalogUpdated?.(latestCatalog, created);
    callbacks.emit({
      type: 'catalog_update',
      catalog: latestCatalog,
      designSystem: created,
      action: 'created',
      ...(didCreateResources
        ? {
            resourcesMutated: true,
            createdResourceCount: createdResources.length,
            ...(createdBrandKit ? { createdBrandKitId: createdBrandKit.id } : {}),
          }
        : {}),
    });
  }
  if (shouldApply) {
    callbacks.emit({ type: 'project_update', project });
  }

  let mountedResourceContracts: string | undefined;
  let appliedDesignSystemTokensCss: string | undefined;
  if (shouldApply) {
    const mergedPoolResources = [
      ...createdResources,
      ...(callbacks.workspaceResources || []).filter(
        (r) => !createdResources.some((cr) => cr.id === r.id)
      ),
    ];
    const mergedPoolKits = createdBrandKit
      ? [
          createdBrandKit,
          ...(callbacks.workspaceBrandKits || []).filter((k) => k.id !== createdBrandKit.id),
        ]
      : [...(callbacks.workspaceBrandKits || [])];
    const builtContracts = buildProgressiveResourceAgentPrompt({
      project,
      stage: 'idea',
      resources: mergedPoolResources,
      brandKits: mergedPoolKits,
      activeDesignSystem: created,
    });
    const combinedContracts = [builtContracts.tier1Prompt, builtContracts.reviewChecklistPrompt]
      .filter(Boolean)
      .join('\n\n');
    if (combinedContracts) mountedResourceContracts = combinedContracts;
    if (extracted.draft?.tokensCss) {
      appliedDesignSystemTokensCss = distillTokensCssForPrompt(extracted.draft.tokensCss, 2400);
    }
  }

  return {
    ok: true,
    slug: created.slug,
    name: created.name,
    category: created.category,
    swatch: created.swatch,
    sourceUrl: extracted.evidence.finalUrl,
    stylesheetsAnalyzed: extracted.evidence.stylesheetsAnalyzed,
    cssVarsFound: extracted.evidence.cssVarsFound,
    appliedToProject: shouldApply,
    activeDesignSystemSlug: project.productGraph.designSystemSlug,
    ...(createdBrandKit ? { createdBrandKitId: createdBrandKit.id } : {}),
    ...(createdResources.length > 0
      ? { createdResourceUris: createdResources.map((r) => r.uri) }
      : {}),
    ...(mountedResourceContracts ? { mountedResourceContracts } : {}),
    ...(appliedDesignSystemTokensCss ? { appliedDesignSystemTokensCss } : {}),
  };
}

/**
 * Human-friendly localized tool progress label shown immediately when `tool-call-streaming-start`
 * fires (while the model is still streaming large JSON arguments such as 40KB `write_html`,
 * `patch_html`, or multi-screen `generate_wireframe_sketch` elements), before `tool.execute` runs.
 */
export function getStreamingToolStartLabel(
  toolName: string,
  stage: StageMode,
  locale: UiLocale = 'zh'
): string {
  const isEn = locale === 'en';
  switch (toolName) {
    case 'write_html':
      return isEn ? 'Authoring HTML screen...' : '正在编写页面源码...';
    case 'patch_html':
      return isEn ? 'Preparing HTML patch...' : '正在准备页面局部修改...';
    case 'read_html':
      return isEn ? 'Reading screen HTML...' : '正在读取页面源码...';
    case 'delete_html':
      return isEn ? 'Deleting screen...' : '正在准备删除页面...';
    case 'rename_screen':
      return isEn ? 'Renaming screen...' : '正在准备重命名页面...';
    case 'reorder_screens':
      return isEn ? 'Reordering screens...' : '正在调整页面顺序...';
    case 'set_prototype_architecture':
      return isEn ? 'Updating prototype architecture...' : '正在更新页面架构策略...';
    case 'generate_wireframe_sketch':
      return isEn ? 'Drawing wireframe sketch...' : '正在绘制线框草图...';
    case 'patch_sketch_elements':
      return isEn ? 'Refining selected wireframe elements...' : '正在局部精修线框元素...';
    case 'update_product_graph':
      return isEn ? 'Updating product brief & directions...' : '正在更新想法方案与产品图谱...';
    case 'create_design_system':
      return isEn ? 'Creating custom design system...' : '正在构建自定义视觉设计规范...';
    case 'update_design_system':
      return isEn ? 'Updating custom design system...' : '正在更新自定义视觉规范...';
    case 'emit_genui_decision':
      return stage === 'idea'
        ? isEn
          ? 'Generating product feature checklist...'
          : '正在生成产品功能清单...'
        : isEn
          ? 'Generating decision card...'
          : '正在生成决策确认卡...';
    case 'propose_stage_action':
      return isEn ? 'Preparing cross-stage handoff...' : '正在生成跨阶段执行建议...';
    case 'run_design_review':
      return isEn ? 'Running design review...' : '正在执行设计审查...';
    case 'resolve_critiques':
      return isEn ? 'Resolving design review items...' : '正在同步审查意见状态...';
    case 'resolve_comments':
      return isEn ? 'Resolving canvas comments...' : '正在同步画布批注状态...';
    case 'search_resources':
      return isEn ? 'Searching workspace design resources...' : '正在检索设计资源库...';
    case 'inspect_resource':
      return isEn ? 'Inspecting design resource details...' : '正在读取设计资源详情...';
    case 'bind_project_resources':
      return isEn ? 'Binding project Brand Kit & resources...' : '正在挂载项目品牌套装与资源...';
    case 'save_workspace_resource':
      return isEn ? 'Saving resource to Workspace Library...' : '正在沉淀并保存设计资源...';
    case 'save_brand_kit':
      return isEn ? 'Saving Workspace Brand Kit...' : '正在组装并保存品牌套装...';
    default:
      return isEn ? 'Running design tool...' : '正在执行设计工具...';
  }
}

/**
 * Streaming Cloud Design Agent Orchestrator (SSE-ready).
 * Supports multi-turn memory, zero-template blank-canvas creation, freeform AI Excalidraw wireframe
 * generation, real pixel-accurate DrawOverlay snapshots, vision capability detection with automatic
 * graceful degradation for text-only models, and actionable error diagnostics.
 */
export async function streamCloudDesignAgent(
  project: ProjectRecord,
  request: AgentRunRequest,
  emit: (event: AgentStreamEvent) => void,
  signal?: AbortSignal,
  resolvedModelOverride?: ResolvedModel,
  actor?: VersionActorInfo,
  onActivity?: () => void,
  onStepTokenUsage?: (stepTokens: number) => void,
  fallbackByokConfigs?: ByokProviderConfig[]
): Promise<AgentRunResponse> {
  const pingActivity = () => {
    if (!signal?.aborted) {
      onActivity?.();
    }
  };
  const runLocale = normalizeUiLocale(request.locale);
  // Strictly require a real configured cloud LLM or authorized local CLI — never fabricate mock output.
  const initialResolvedModel: ResolvedModelTarget | null = resolvedModelOverride
    ? { kind: 'cloud', ...resolvedModelOverride }
    : resolveModelRuntime(request.byok, { onStreamActivity: pingActivity });
  if (!initialResolvedModel) {
    if (isLocalCliProvider(request.byok?.provider)) {
      const policy = getLocalCliAccessPolicy();
      if (!policy.allowed) {
        const rawErr = `${policy.reason || '当前环境已禁用本地 CLI 接入'}｜请在右上角「模型配置」中切换云端 API 或启用本地 CLI 环境变量。`;
        throw new Error(runLocale === 'en' ? translateUiText(rawErr, 'en') : rawErr);
      }
    }
    throw new ModelNotConfiguredError(
      runLocale === 'en'
        ? translateUiText(MODEL_NOT_CONFIGURED_MESSAGE, 'en')
        : MODEL_NOT_CONFIGURED_MESSAGE
    );
  }
  let resolvedModel: ResolvedModelTarget = initialResolvedModel;
  const resolvedFailoverQueue: ResolvedModelTarget[] = [];
  if (!resolvedModelOverride && Array.isArray(fallbackByokConfigs) && fallbackByokConfigs.length > 0) {
    const primaryKey = `${initialResolvedModel.provider}::${initialResolvedModel.modelId}::${
      initialResolvedModel.kind === 'cloud' ? initialResolvedModel.baseUrl || '' : ''
    }`;
    const seenKeys = new Set<string>([primaryKey]);
    for (const candidateCfg of fallbackByokConfigs) {
      const candidateResolved = resolveModelRuntime(candidateCfg, { onStreamActivity: pingActivity });
      if (!candidateResolved) continue;
      const key = `${candidateResolved.provider}::${candidateResolved.modelId}::${
        candidateResolved.kind === 'cloud' ? candidateResolved.baseUrl || '' : ''
      }`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        resolvedFailoverQueue.push(candidateResolved);
      }
    }
  }

  const next: ProjectRecord = normalizeProjectScreens(
    normalizeProjectWireframeCompat(JSON.parse(JSON.stringify(project)))
  );
  const resolvedSketchStyleSlug = resolveWireframeConfig(
    next.productGraph.wireframeTemplateSlug,
    next.productGraph.wireframeConfig
  ).styleSlug;
  const stage: StageMode = request.stage;
  const activeFilePath =
    (request.activeFilePath && request.activeFilePath in next.files ? request.activeFilePath : undefined) ||
    next.activeScreenFilePath ||
    resolveEntryScreenFilePath(next);
  const currentHtml = next.files[activeFilePath] || '';
  const initialPrototypeFilePaths = Object.keys(next.files);
  const initialFileCount = initialPrototypeFilePaths.length;
  const isBlankProject = initialFileCount === 0;
  const hadSketchBefore = extractLiveSketchElements(next.sketchSceneJson).length > 0;
  const workflowAtStart = evaluateStageWorkflow(next);
  const toolSteps: AgentToolStepRecord[] = [];
  const actionsTaken: string[] = [];
  const writtenScreensThisRun = new Set<string>();
  const shouldPreserveDsOverrideOnPartialSync = (): boolean => {
    if (isBlankProject || !workflowAtStart.prototypeDesignSystemChanged) return false;
    return !initialPrototypeFilePaths.every(
      (fp) => !(fp in next.files) || writtenScreensThisRun.has(fp)
    );
  };
  const finalVersionIdByScreen = new Map<string, string>();
  const primaryIntentLabelByScreen = new Map<string, string>();
  const effectiveActor = actor ?? request.actor;
  const versionActorFields = effectiveActor
    ? {
        ...(effectiveActor.userId?.trim()
          ? { createdByUserId: effectiveActor.userId.trim() }
          : {}),
        ...(effectiveActor.userName?.trim()
          ? { createdByName: effectiveActor.userName.trim().slice(0, 80) }
          : {}),
        ...(effectiveActor.role ? { createdByRole: effectiveActor.role } : {}),
      }
    : {};
  let switchStage: StageMode | undefined;
  let stageProposal: StageActionProposal | undefined;
  let thinkingAcc = '';
  let latestCatalogForResponse: AssetCatalog | undefined;
  const createdDesignSystems: DesignSystemCatalogItem[] = [];
  let resourcesMutatedThisRun = false;
  let createdResourceCountThisRun = 0;
  let createdBrandKitIdThisRun: string | undefined;

  const localizeStepText = (txt: string): string =>
    runLocale === 'en' ? translateUiText(normalizeLegacyIdeaTraceLabel(txt), 'en') : txt;

  const activeToolCallIdStorage = new AsyncLocalStorage<string | undefined>();
  const pendingStreamingToolSteps = new Map<
    string,
    { step: AgentToolStepRecord; startMs: number }
  >();
  const seenOrExecutedToolCallIds = new Set<string>();
  const inFlightToolPromises = new Set<Promise<unknown>>();

  const announceStreamingToolStart = (toolCallId: string, toolName: string) => {
    if (!toolCallId || !toolName) return;
    if (seenOrExecutedToolCallIds.has(toolCallId) || pendingStreamingToolSteps.has(toolCallId)) {
      return;
    }
    const startMs = Date.now();
    const step: AgentToolStepRecord = {
      id: `tool-${startMs}-${Math.random().toString(36).slice(2, 6)}`,
      name: toolName,
      label: getStreamingToolStartLabel(toolName, stage, runLocale),
      status: 'running',
    };
    toolSteps.push(step);
    pendingStreamingToolSteps.set(toolCallId, { step, startMs });
    emit({ type: 'tool_start', step: { ...step } });
  };

  const finalizeUnclaimedStreamingToolStep = (
    toolCallId: string,
    outcome?: { isError?: boolean; detail?: string; suppressBroadcast?: boolean }
  ) => {
    const pending = pendingStreamingToolSteps.get(toolCallId);
    if (!pending) return;
    pendingStreamingToolSteps.delete(toolCallId);
    pending.step.status = outcome?.isError ? 'error' : 'done';
    pending.step.durationMs = Date.now() - pending.startMs;
    if (outcome?.detail) {
      pending.step.detail = localizeStepText(outcome.detail);
    }
    if (!outcome?.suppressBroadcast) {
      emit({ type: 'tool_done', step: { ...pending.step } });
    }
  };

  const runToolStep = async <T>(
    name: string,
    label: string,
    fn: () => Promise<T>,
    detail?: string,
    resolveDoneLabel?: (result: T) => string | undefined
  ): Promise<T> => {
    pingActivity();
    const activeTcId = activeToolCallIdStorage.getStore();
    const preStarted =
      activeTcId && pendingStreamingToolSteps.get(activeTcId)?.step.name === name
        ? pendingStreamingToolSteps.get(activeTcId)
        : undefined;
    if (activeTcId && preStarted) {
      pendingStreamingToolSteps.delete(activeTcId);
    }

    const start = preStarted ? preStarted.startMs : Date.now();
    const localizedLabel = localizeStepText(label);
    const localizedDetail = detail ? localizeStepText(detail) : detail;
    const step: AgentToolStepRecord = preStarted
      ? preStarted.step
      : {
          id: `tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name,
          label: localizedLabel,
          status: 'running',
          detail: localizedDetail,
        };

    if (preStarted) {
      const changed = step.label !== localizedLabel || step.detail !== localizedDetail;
      step.label = localizedLabel;
      step.detail = localizedDetail;
      if (changed) {
        emit({ type: 'tool_start', step: { ...step } });
      }
    } else {
      toolSteps.push(step);
      emit({ type: 'tool_start', step: { ...step } });
    }

    try {
      const result = await fn();
      pingActivity();
      const refinedLabel = resolveDoneLabel?.(result);
      if (refinedLabel) {
        step.label = localizeStepText(refinedLabel);
      }
      step.status = 'done';
      step.durationMs = Date.now() - start;
      emit({ type: 'tool_done', step: { ...step } });
      return result;
    } catch (err) {
      step.status = 'error';
      step.durationMs = Date.now() - start;
      const rawErr = err instanceof Error ? err.message : String(err);
      step.detail = localizeStepText(rawErr);
      emit({ type: 'tool_done', step: { ...step } });
      throw err;
    }
  };

  const extractManifestName = (manifestJson: string): string | undefined => {
    if (!manifestJson) return undefined;
    try {
      const parsed = JSON.parse(manifestJson) as { name?: string };
      return typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  const isCustomInitialSlug = /^custom-/i.test((next.productGraph.designSystemSlug || '').trim());
  const initialDsLabel = isCustomInitialSlug
    ? '自定义规范'
    : (next.productGraph.designSystemSlug || '').trim() || '默认规范';
  const [
    dsBundle,
    stageSkills,
    craftGuide,
    templateGuide,
    assetCatalog,
    workspaceBrandAssets,
    initialWorkspaceResources,
    initialWorkspaceBrandKits,
  ] =
    await runToolStep(
      'load_context',
      stage === 'idea'
        ? `读取项目方案与设计规范「${initialDsLabel}」`
        : `读取设计规范「${initialDsLabel}」与工艺细则`,
      () =>
        Promise.all([
          loadDesignSystemBundle(next.productGraph.designSystemSlug, next.workspaceId).catch(
            () => ({
              slug: next.productGraph.designSystemSlug,
              designMd: '',
              tokensCss: '',
              componentsHtml: '',
              manifestJson: '',
              isCustom: false,
            })
          ),
          loadStageSkillPrompt(stage, { hasExistingPrototype: !isBlankProject }),
          loadCraftGuide(stage),
          stage === 'idea'
            ? Promise.resolve('')
            : loadTemplateGuide(
                stage === 'sketch'
                  ? resolvedSketchStyleSlug
                  : next.productGraph.prototypeTemplateSlug
              ),
          loadAssetCatalog(next.workspaceId).catch(() => null),
          stage === 'prototype'
            ? listWorkspaceBrandAssets(next.workspaceId || 'ws-demo').catch(
                () => [] as WorkspaceBrandAssetRecord[]
              )
            : Promise.resolve([] as WorkspaceBrandAssetRecord[]),
          listWorkspaceResources({
            workspaceId: next.workspaceId || 'ws-demo',
            projectId: next.id,
          }).catch(() => [] as WorkspaceResourceRecord[]),
          listWorkspaceBrandKits(next.workspaceId || 'ws-demo').catch(
            () => [] as WorkspaceBrandKitRecord[]
          ),
        ]),
      isCustomInitialSlug || !next.productGraph.designSystemSlug
        ? 'DESIGN.md'
        : `${next.productGraph.designSystemSlug}/DESIGN.md`,
      ([bundle]) => {
        const displayName = extractManifestName(bundle.manifestJson);
        if (!displayName || !bundle.isCustom) return undefined;
        return stage === 'idea'
          ? `读取项目方案与设计规范「${displayName}」`
          : `读取设计规范「${displayName}」与工艺细则`;
      }
    );
  let workspaceResources = [...initialWorkspaceResources];
  let workspaceBrandKits = [...initialWorkspaceBrandKits];
  const resolveCurrentActiveDesignSystemItem = (): DesignSystemCatalogItem | null => {
    const activeCatalog = latestCatalogForResponse || assetCatalog;
    return (
      activeCatalog?.designSystems.find(
        (d) => d.slug === next.productGraph.designSystemSlug
      ) || null
    );
  };
  const getActiveTier1Resources = (): WorkspaceResourceRecord[] =>
    resolveActiveProjectResourceBundle({
      project: next,
      resources: workspaceResources,
      brandKits: workspaceBrandKits,
      activeDesignSystem: resolveCurrentActiveDesignSystemItem(),
      contextRefs: request.contextRefs,
    }).tier1Resources;

  const activeDsDisplayName =
    extractManifestName(dsBundle.manifestJson) ||
    (/^custom-/i.test((dsBundle.slug || '').trim()) ? '自定义规范' : dsBundle.slug);

  const sketchSummary = summarizeSketchForPrompt(next.sketchSceneJson);
  const sketchScreenCount = countSketchScreenFrames(next.sketchSceneJson);
  const contextNote =
    request.contextRefs && request.contextRefs.length > 0
      ? `Explicit @Context References:\n${request.contextRefs
          .map((c) => {
            if (c.kind === 'file' && c.value === '*') {
              const allEntries = Object.entries(next.files);
              if (allEntries.length === 0) return `- All Screens: (none yet)`;
              const perFileCap = Math.max(2000, Math.floor(32000 / Math.max(1, allEntries.length)));
              return `- All Prototype Screens (${allEntries.length} pages):\n${allEntries
                .map(([fp, rawContent]) => {
                  const content = dehydrateBrandAssetDataUrlsForPrompt(
                    rawContent,
                    workspaceBrandAssets
                  );
                  const meta = next.productGraph.screens.find((s) => s.filePath === fp);
                  const titleTag = meta?.title ? ` 「${meta.title}」` : '';
                  const snippet = content.slice(0, perFileCap);
                  const truncated = content.length > perFileCap ? '\n<!-- truncated; use read_html for full source -->' : '';
                  return `  * ${fp}${titleTag} (${content.length} chars):\n\`\`\`html\n${snippet}${truncated}\n\`\`\``;
                })
                .join('\n')}`;
            }
            if (c.kind === 'file' && next.files[c.value]) {
              const dehydratedFile = dehydrateBrandAssetDataUrlsForPrompt(
                next.files[c.value],
                workspaceBrandAssets
              );
              const snippet = dehydratedFile.slice(0, 12000);
              return `- File ${c.value} (${dehydratedFile.length} chars):\n\`\`\`html\n${snippet}\n\`\`\``;
            }
            if (c.kind === 'sketch' && sketchSummary) {
              return `- Referenced Sketch Canvas (${c.label}):\n${sketchSummary}`;
            }
            if (c.kind === 'brand-kit' || c.kind === 'resource') {
              return formatMentionedResourceContextNote(
                c,
                workspaceResources,
                workspaceBrandKits,
                stage
              );
            }
            return `- [${c.kind}] ${c.label}: ${c.value}`;
          })
          .join('\n')}`
      : '';

  const targetedDomNote =
    request.annotation?.targetedElements && request.annotation.targetedElements.length > 0
      ? `Targeted DOM Elements inside Annotation Region:\n${request.annotation.targetedElements
          .map(
            (el) =>
              `- <${el.tag} data-od-id="${el.id}"> "${el.text.slice(0, 80)}" | HTML: ${el.htmlSnippet}`
          )
          .join('\n')}`
      : '';

  // Execute real cloud LLM with full tool calling and streaming
    const hasIncomingImages = Boolean(
      request.sketchPngBase64 ||
        request.annotation?.screenshotBase64 ||
        (request.referenceImages && request.referenceImages.length > 0)
    );
    let visionDegradeNotice = '';
    if (hasIncomingImages && !resolvedModel.visionSupported) {
      visionDegradeNotice =
        runLocale === 'en'
          ? `Note: Active model "${resolvedModel.modelId}" does not support image input; automatically fell back to text and DOM context (switch to an image-capable model in "Model Settings" at top-right if needed).`
          : `提示：当前模型「${resolvedModel.modelId}」不支持图片输入，已自动降级为纯文本与 DOM 结构上下文处理（如需读取图片，请在右上角「模型配置」中切换支持图片的模型）。`;
      const warnChunk = `${visionDegradeNotice}\n`;
      thinkingAcc += warnChunk;
      emit({ type: 'thinking_delta', delta: warnChunk });
    }

    const activeTension = next.productGraph.tensionCards.find(
      (t) => t.id === next.productGraph.activeTensionId
    );
    // Single source of truth with Right Idea Spec Sheet & stageWorkflow.ts
    const effectiveScope = getEffectiveIdeaScope(next.productGraph);
    const ideaFeaturePromptCtx = buildIdeaFeaturePromptContext(effectiveScope);
    const resolvedDecisions = ideaFeaturePromptCtx.resolvedDecisions;

    const ideaFullSpecContext =
      stage === 'idea'
        ? [
            next.productGraph.tensionCards.length > 0
              ? `Current Step 02 Product Directions (${next.productGraph.tensionCards.length}):\n${next.productGraph.tensionCards
                  .map(
                    (t) =>
                      `- ${t.id === next.productGraph.activeTensionId ? '[ACTIVE] ' : ''}${t.id}: 「${t.title}」 — ${t.tagline} | 人群: ${t.persona} | 差异: ${t.differentiator} | 推荐规范: ${t.recommendedDesignSystem}`
                  )
                  .join('\n')}`
              : 'Current Step 02 Product Directions: (empty — not generated yet)',
            ideaFeaturePromptCtx.step03Checklist,
            assetCatalog && assetCatalog.designSystems.length > 0
              ? formatAvailableDesignSystemsForPrompt(assetCatalog.designSystems)
              : '',
          ]
            .filter(Boolean)
            .join('\n\n')
        : '';

    const hasExistingSketch = Boolean(sketchSummary);
    const hasExistingPrototype = Object.keys(next.files).length > 0;
    const isFastTrackIdeaPrototypeSync = stage === 'prototype' && request.syncSource === 'idea';
    const sketchIsStaleForPrototype =
      stage === 'prototype' &&
      (isFastTrackIdeaPrototypeSync ||
        (workflowAtStart.sketchStaleFromIdea &&
          request.syncSource !== 'sketch' &&
          request.syncSource !== 'idea-and-sketch'));

    const openCritiques = (next.critiques || []).filter(
      (c) => !c.resolved && (!c.stage || c.stage === stage)
    );
    const openComments = (next.comments || []).filter((c) => c.status === 'open');
    const isReverseSyncRun =
      request.syncSource === 'prototype-to-idea' ||
      request.syncSource === 'prototype-to-sketch' ||
      request.syncSource === 'prototype-to-idea-and-sketch';
    const reversePrototypeDigest =
      isReverseSyncRun && hasExistingPrototype
        ? extractPrototypeStructureDigest(
            next.files,
            next.productGraph.screens,
            resolveEntryScreenFilePath(next)
          ).markdownDigest
        : '';
    const sketchElementIndexContext =
      stage === 'sketch'
        ? summarizeSketchElementsForAgent(next.sketchSceneJson, request.selectedSketchElementIds)
        : '';

    const stageOpenCritiqueChecklist =
      openCritiques.length > 0
        ? `Active Unresolved Design Review Checklist for ${STAGE_META[stage].shortTitle} (${openCritiques.length} items in top-right「审查」drawer — call \`resolve_critiques\` right after fixing them so the drawer badge clears!):\n${openCritiques
            .slice(0, 20)
            .map(
              (c, i) =>
                `${i + 1}. [id=${c.id}] (${c.severity}) ${c.title} — ${c.comment} | Fix: ${c.fixPrompt}`
            )
            .join('\n')}`
        : '';

    const prototypeLiveFeedbackContext =
      stage === 'prototype'
        ? [
            stageOpenCritiqueChecklist,
            openComments.length > 0
              ? `Active Open Canvas Pin / Guest Comments (${openComments.length} items — call \`resolve_comments\` right after fixing them so pins clear!):\n${openComments
                  .slice(0, 20)
                  .map(
                    (c, i) =>
                      `${i + 1}. [id=${c.id}] [${c.filePath} · ${c.elementLabel}] ${c.author}: ${c.body}`
                  )
                  .join('\n')}`
              : '',
            workflowAtStart.showPrototypeSyncBanner
              ? `Pending Upstream Drift Banner on「3 原型」: ${[
                  workflowAtStart.prototypeStaleFromIdea
                    ? `「1 想法」changed (${workflowAtStart.prototypeIdeaChanges.join('、')})`
                    : '',
                  workflowAtStart.prototypeStaleFromSketch
                    ? `「2 草图」canvas modified (${workflowAtStart.sketchElementCount} elements)`
                    : '',
                ]
                  .filter(Boolean)
                  .join(' & ')}. If the user asks in chat to sync/update this prototype with the latest Idea/Sketch, pass \`syncedWithUpstream: true\` on \`write_html\`/\`patch_html\` so the banner clears automatically. For unrelated minor tweaks, leave \`syncedWithUpstream\` false.`
              : '',
          ]
            .filter(Boolean)
            .join('\n\n')
        : stage === 'sketch'
          ? [
              stageOpenCritiqueChecklist,
              workflowAtStart.showSketchSyncBanner
                ? `Pending Upstream Drift Banner on「2 草图」: 「1 想法」changed (${workflowAtStart.sketchIdeaChanges.join('、')}). If the user asks in chat to redraw/update the sketch to match the latest Idea, pass \`syncedWithUpstream: true\` on \`generate_wireframe_sketch\` or \`patch_sketch_elements\` so the banner clears automatically. For unrelated minor layout tweaks, leave \`syncedWithUpstream\` false.`
                : '',
            ]
              .filter(Boolean)
              .join('\n\n')
          : stageOpenCritiqueChecklist;

    const crossStageHandoffRules = [
      `CROSS-STAGE INTENT & HANDOFF CARD RULE (APPLIES TO ALL STAGES):`,
      `- Your write tools are strictly locked to the current stage (${STAGE_META[stage].shortTitle}) so you NEVER accidentally mutate other stages behind the user's back.`,
      `- However, users naturally drive the workflow through chat! Whenever the user asks to:`,
      `  1. Advance to a downstream stage (e.g. "按这个画草图", "帮我出草图", "直接生成原型", "按草图生成可交互原型"),`,
      `  2. Sync upstream edits into a downstream stage (e.g. "把刚改的想法同步到草图", "按新想法更新原型", "按新草图更新原型"), OR`,
      `  3. Edit an artifact owned by ANOTHER stage (e.g. asking to tweak HTML/button colors while in「1 想法」/「2 草图」, asking to add a wireframe box while in「3 原型」, or asking to edit Step 01–04 Idea specs — including creating or switching a visual design system — while in「2 草图」/「3 原型」):`,
      `  YOU MUST call \`propose_stage_action\` (never with targetStage === "${stage}") to surface a 1-click confirmation Handoff Card right below your reply!`,
      request.locale === 'en'
        ? `- Provide a concise English \`buttonLabel\` (e.g. "Switch to 2 Sketch & Draw Wireframe", "Switch to 3 Prototype & Update Button"), a crisp 1-sentence \`reason\`, a short human-readable \`displayPrompt\`, a concrete executable \`followUpPrompt\`, and \`syncSource\` when advancing/syncing (\`initial\`, \`idea\`, \`sketch\`, or \`idea-and-sketch\`).`
        : `- Provide a concise Chinese \`buttonLabel\` (e.g. "切至 2 草图并生成线框", "切至 3 原型并修改按钮"), a crisp 1-sentence \`reason\`, a short human-readable \`displayPrompt\`, a concrete executable \`followUpPrompt\`, and \`syncSource\` when advancing/syncing (\`initial\`, \`idea\`, \`sketch\`, or \`idea-and-sketch\`).`,
      `- NEVER pretend you modified another stage's artifact, and NEVER leave the user with a dead-end "请手动去右上角切换" without calling \`propose_stage_action\`.`,
    ].join('\n');

    const stageSpecificRules =
      stage === 'idea'
        ? [
            `STRICT STAGE BOUNDARY — YOU ARE IN STAGE 1 (想法 IDEA) ONLY:`,
            `- The Right Idea Spec Sheet is organized into 4 progressive steps so the user has zero ambiguity:`,
            `  * Step 01 产品简报 (brief) & Project Name (projectName): Refine and structure the user's brief (or rename the project) via \`update_product_graph\` while preserving EVERY explicit detail the user requested.`,
            `  * Step 02 产品方向 (tensionCards / activeTensionId via \`update_product_graph\`): Craft 3 mutually exclusive product positioning strategies — each with distinct title, tagline, target persona (面向人群), differentiator (核心差异), and its own domain-matched \`recommendedDesignSystem\` + \`accentHint\` (weigh diverse polarities across dark, crisp light/cool, bold, and warm editorial specs instead of giving all 3 directions the same default palette). When user simply picks/switches direction via chat, pass ONLY \`activeTensionId\`.`,
            runLocale === 'en'
              ? `  * Step 03 Product Features (\`emit_genui_decision\` to create/rebuild, OR \`update_product_graph.selectedScopeIds\` to toggle/narrow existing checklist items without wiping labels): Emit ONE focused product feature checklist (strongly prefer kind="multi-choice" with 4–5 concrete modules, \`Core\`/\`Optional\` tags, and defaultSelected pre-checking the ~3 core modules; use "Product Features" or a concise domain title without "MVP"/"v1" wording) orthogonal to and compatible with ALL 3 directions in Step 02.`
              : `  * Step 03 产品功能 (\`emit_genui_decision\` to create/rebuild, OR \`update_product_graph.selectedScopeIds\` to toggle/narrow existing checklist items without wiping labels): Emit ONE focused product feature checklist (strongly prefer kind="multi-choice" with 4–5 concrete modules, \`核心\`/\`可选\` tags, and defaultSelected pre-checking the ~3 core modules; use "产品功能" or a concise domain title without "首版"/"v1" wording) orthogonal to and compatible with ALL 3 directions in Step 02.`,
            `  * Step 04 视觉设计规范 (\`update_product_graph.designSystemSlug\` / \`create_design_system\` / \`update_design_system\`):`,
            `    - VISUAL POLARITY & COLOR TEMPERATURE DIVERSITY: Whenever recommending, choosing, or designing a visual system, weigh the full spectrum of polarities and temperatures genuinely suited to the product domain — dark immersive (\`spotify\`, \`raycast\`, \`framer\`, \`supabase\`, \`discord\`, \`clickhouse\`), crisp light / cool minimal (\`vercel\`, \`stripe\`, \`apple\`, \`github\`, \`notion\`, \`bento\`, \`openai\`, \`coinbase\`), high-contrast / expressive (\`brutalism\`, \`shopify\`, \`figma\`, \`duolingo\`), or warm paper / editorial (\`editorial\`, \`claude\`, \`cursor\`, \`claymorphism\`) when long-form reading or calm craft genuinely fits. Do NOT default unprompted to warm-white background + ink-black text + olive/forest-green accent (暖白底 + 墨黑字 + 墨绿/橄榄绿) across unrelated domains.`,
            `    - To switch to an existing built-in or custom design system (e.g. "换成 spotify 深色风格" / "换成 vercel 极简亮色风格" / "换成 editorial 阅读风格"), pass a valid slug from Available Design System Slugs to \`update_product_graph.designSystemSlug\`.`,
            `    - To EXTRACT a design system from a live website URL provided by the user (e.g. "从 https://linear.app 提炼设计规范" / "参考 stripe.com 的视觉风格"), call \`create_design_system\` with \`sourceUrl: "<url>"\` directly! It fetches and analyzes the site's real CSS tokens, palette, typography, and radii, persists a domain-neutral visual spec into Step 04, and applies it by default.`,
            runLocale === 'en'
              ? `    - To ADD / CREATE a new custom visual design system, IMMEDIATELY call \`create_design_system\` with a crisp English/brand name, concise description, cohesive domain-matched color tokens (\`bgColor\`, \`surfaceColor\`, \`inkColor\`, \`mutedColor\`, \`accentColor\`), \`radiusPx\`, \`styleMood\`, typography guidance, and a complete practical English \`designMd\`! It persists directly into Step 04 of the Right "Idea" canvas and applies to the project by default (\`applyToProject: true\`; pass \`applyToProject: false\` only when the user explicitly asks to add options without switching).`
              : `    - To ADD / CREATE a new custom visual design system (e.g. "你可以帮我增加新的视觉设计规范么", "按品牌配色新增一套视觉规范", "根据我上传的参考图新建一套规范", or turning a previously drafted palette into a real selectable option), IMMEDIATELY call \`create_design_system\` with a crisp Chinese/brand name, concise description, cohesive domain-matched color tokens (\`bgColor\`, \`surfaceColor\`, \`inkColor\`, \`mutedColor\`, \`accentColor\` — dark, crisp-light, cool, or warm as fits the brief), \`radiusPx\`, \`styleMood\`, typography guidance, and a complete practical Chinese \`designMd\`! It persists directly into Step 04 of the Right「想法」canvas (with live DESIGN.md, tokens.css, and component specimen preview) and applies to the project by default (\`applyToProject: true\`; pass \`applyToProject: false\` only when the user explicitly asks to add options without switching).`,
            `    - To tweak an existing custom (\`custom-*\`) design system in this workspace, call \`update_design_system\` (and pass updated \`designMd\` whenever you revise visual guidelines). Built-in design systems are read-only — call \`create_design_system\` to create a custom variant.`,
            `    - NEVER say Step 04 only supports built-in design systems or that custom design systems cannot be added — even if an earlier message in conversation history claimed that limitation, custom visual design system creation IS NOW FULLY SUPPORTED via \`create_design_system\`; call it immediately instead of replying with text-only drafts.`,
            `- WHEN REFINING EXISTING IDEA: Only pass the fields the user asked to change to \`update_product_graph\` — NEVER clobber existing \`tensionCards\`, \`activeTensionId\`, or Step 03 product features unless explicitly requested.`,
            `- STAGE 1 REQUIREMENT REVIEW (\`run_design_review\`): When asked to review/audit the Stage 1 product definition, evaluate target persona/scenario sharpness, direction differentiation & trade-offs, P0/P1 scope completeness (missing onboarding/auth/permission/empty/edge workflows), and visual system fit, publishing structured actionable findings via \`run_design_review\` (and calling \`resolve_critiques\` right after applying fixes via \`update_product_graph\` / \`emit_genui_decision\`).`,
            hasExistingSketch || hasExistingPrototype
              ? `- DOWNSTREAM ARTIFACTS ALREADY EXIST (${hasExistingSketch ? 'Sketch wireframe exists' : 'no Sketch'}, ${hasExistingPrototype ? `${Object.keys(next.files).length} Prototype screen(s) exist` : 'no Prototype'}): You are revising Stage 1 (想法) ONLY. After saving your Idea updates, concisely tell the user they can sync downstream via the right bottom bar — and if they explicitly asked to sync Sketch or Prototype too, ALSO call \`propose_stage_action\` so they can execute it in 1 click.`
              : `- NEVER output HTML code. Stay in Stage 1 unless the user asks to move to Sketch or Prototype — if they ask to advance now, call \`propose_stage_action\`.`,
            request.locale === 'en'
              ? `- In your reply, refer to the right panel as the right "Idea" canvas — NEVER say "the card below" because the Step 03 Product Features checklist renders on the RIGHT canvas, not inside chat. Write briefs, direction cards, feature modules, and custom DESIGN.md specs in concise, natural English unless the user explicitly writes in Chinese.`
              : `- In your reply, refer to the right panel as 右侧「想法」画布 — NEVER say "下面的卡片" because the Step 03「产品功能」checklist renders on the RIGHT canvas, not inside chat.`,
          ].join('\n')
        : stage === 'sketch'
          ? buildSketchStageSystemRules({
              wireframeTemplateSlug: next.productGraph.wireframeTemplateSlug,
              wireframeConfig: next.productGraph.wireframeConfig,
              existingPrototypeScreenCount: Object.keys(next.files).length,
              locale: request.locale,
            })
          : buildPrototypeStageSystemRules({
              wireframeTemplateSlug: next.productGraph.wireframeTemplateSlug,
              wireframeConfig: next.productGraph.wireframeConfig,
              prototypeConfig: next.productGraph.prototypeConfig,
              sketchScreenCount,
              hasSketch: hasExistingSketch,
              sketchIsStale: sketchIsStaleForPrototype,
              hasExistingPrototype,
              existingScreenCount: initialFileCount,
              syncSource: request.syncSource,
              locale: request.locale,
            });

    const currentDate = formatCurrentDateContext();
    const ideaAnchorPolicy =
      stage === 'idea'
        ? resolveIdeaDesignSystemAnchorPolicy({
            designSystemSlug: dsBundle.slug,
            designSystemLocked: next.productGraph.designSystemLocked,
            isCustom: dsBundle.isCustom,
            hasExplicitDesignSystemRef: Boolean(
              request.contextRefs?.some((c) => c.kind === 'design-system')
            ),
            prompt: request.prompt,
          })
        : { deferAnchor: false as const };
    const designSystemContext = buildDesignSystemPromptContext({
      slug: dsBundle.slug,
      displayName: activeDsDisplayName,
      isCustom: dsBundle.isCustom,
      designMd: dsBundle.designMd,
      tokensCss: dsBundle.tokensCss,
      stage,
      deferAnchor: ideaAnchorPolicy.deferAnchor,
      deferReason: ideaAnchorPolicy.deferReason,
    });

    // Segment system prompt into cacheable static specification prefix + dynamic project/turn state suffix
    // so Anthropic / OpenRouter `cacheControl: { type: 'ephemeral' }` and OpenAI / DeepSeek prefix caching hit reliably.
    const staticSystemPrompt = [
      `You are HiDesign — a senior product designer, UX architect, and frontend craftsperson.`,
      `Current Stage: ${stage.toUpperCase()} (1 想法 Idea → 2 草图 Sketch → 3 可交互 HTML 原型 Prototype).`,
      designSystemContext,
      templateGuide ? `Template Rules:\n${templateGuide}` : '',
      stageSkills ? `Stage Skills:\n${stageSkills}` : '',
      craftGuide ? `Universal Design Craft & Anti-AI-Slop Reference:\n${craftGuide}` : '',
      `ANTI-AI-SLOP & HUMAN VOICE CONTRACT (STRICT):`,
      request.locale === 'en'
        ? `- VOICE & NATURAL ENGLISH: The active UI language is English. Reply like an experienced human product designer sitting next to the user — direct, specific, restrained, natural English (unless the user explicitly writes their prompt in Chinese and asks for Chinese). NEVER echo internal metadata tags like "[Stage: idea]" or "[Executed: ...]" in your reply.`
        : `- VOICE & NATURAL CHINESE: Reply like an experienced human product designer sitting next to the user — direct, specific, restrained, natural Chinese (even between tool calls — never switch to English narration). NEVER echo internal metadata tags like "[Stage: idea]" or "[Executed: ...]" in your reply.`,
      `- BANNED AI COPY CLICHES (in chat, briefs, direction cards, AND prototype UI): Never use empty marketing filler or robotic transitions such as 「赋能」「一站式」「全方位」「极致」「颠覆性」「底层逻辑」「组合拳」「痛点」「打造」「纵观」「总而言之」「不仅……而且」「希望这能帮到您」「如果您还有任何需求」「太棒了！」 or English "all-in-one / seamless / unlock your potential / elevate your workflow". Vary sentence length naturally instead of rigid 3-item symmetric parallelisms. Avoid cliché AI brand names like FlowBoard / Nexa / Lumina / Aurora / 极光 / 智汇.`,
      stage === 'prototype'
        ? [
            `- PROTOTYPE ANTI-SLOP P0 GATES (auto-linted on every write_html / patch_html):`,
            `  1. Color & Surface: NEVER hardcode Tailwind default indigo/violet (#6366f1 / #4f46e5 / #7c3aed / #8b5cf6 / #a855f7), NEVER use purple→blue or blue→cyan "trust" gradients, NEVER use gradient text (background-clip: text), NEVER place decorative blurred glow orbs (filter: blur(>=40px)). Keep 70–90% clean neutrals and reserve ONE accent (--accent) for 2–3 key focal triggers per viewport.`,
            `  2. Icons & Ornament: NEVER use emojis (✨ 🚀 🎯 ⚡ 🔥 💡 🎨) as UI icons or list bullets. Use crisp 1.5–1.8px monoline inline SVG icons (stroke="currentColor") or pure typography.`,
            `  3. Layout & Cards: NEVER use centered hero + 3 identical KPI/feature cards boilerplate, NEVER nest rounded cards inside rounded cards, NEVER combine border-radius with thick colored border-left accents. Pick ONE unified border-radius scale and prefer asymmetric / task-oriented layouts, hairlines, and purposeful whitespace.`,
            `  4. Typography & CJK Craft: NEVER set Latin-tight line-height (<=1.2) or negative letter-spacing on Chinese headlines — use line-height: 1.3–1.4 and letter-spacing: 0 for CJK headings, 1.65–1.8 for CJK body, tabular-nums for numbers/dates/metrics, and letter-spacing >= 0.06em on any ALL-CAPS Latin label.`,
            `  5. Honest Copy & Real States: NEVER fabricate hype metrics ("10× faster", "99.9% uptime", "50,000+ teams", "效率提升 300%") or placeholder filler ("Lorem ipsum", "Feature 1", "张三(CEO)"). Ship realistic domain items plus real hover, :focus-visible, empty, loading, and error states.`,
            `  6. Self-Correction: If write_html or patch_html returns any [Anti-Slop P0] warning, immediately call patch_html to resolve it before finishing.`,
          ].join('\n')
        : '',
      stage === 'prototype'
        ? `- DESIGN ARTIFACT TYPOGRAPHY & STYLE INDEPENDENCE: Never hardcode the host tool's font (MiSans) or shell colors into user prototypes. Always derive typography (--font-display, --font-body, --font-mono), surface palette (--bg, --surface, --fg, --muted, --border, --accent), and radii directly from the active Design System (${dsBundle.slug}) or the user's explicit visual mood.`
        : '',
      stage === 'prototype'
        ? `- RESPONSIVE SPLIT-PANE LAYOUT CRAFT: Prototypes are previewed inside split-pane canvases (760px–960px wide) as well as desktop & mobile viewports. Always style header/nav links and buttons with \`white-space: nowrap; flex-shrink: 0;\`, keep top navigation concise (3–5 items), and use \`flex-wrap: wrap\` or compact secondary bars on narrow widths so Chinese/CJK navigation text NEVER wraps into vertical single-character columns.`
        : '',
      [
        `UNIFIED RESOURCE LIBRARY AUTHORING, PRECIPITATION & BRAND KIT ASSEMBLY (AVAILABLE IN ALL STAGES):`,
        `- When the user asks to author, save, or precipitate an asset into the Workspace Resource Library, call \`save_workspace_resource\` directly: supports \`glossary\` (Markdown/JSON preferred & forbidden brand terms), \`checklist\` (Markdown design review gates), \`skill\` (Markdown craft rules), \`dataset\` (realistic JSON array or CSV with header), \`vector\` (SVG logo/mark + optional \`darkVariantSvg\` for dual-polarity light/dark logos), \`icon-pack\` (monoline \`currentColor\` SVG sprite or icon map), \`component\` (reusable HTML/CSS/JS UI component auto-tokenized to CSS variables — authored fresh in \`content\` or precipitated from a screen/template via \`sourceScreenFilePath\` / \`sourceOdId\`), \`motion\` (Canvas 2D JS/HTML or Lottie JSON), \`template\` (Stage 2/3 template or \`precipitateFromProject: true\` to package live screens/wireframe), and \`stencil\` (Stage 2 Excalidraw wireframe module or \`precipitateFromProject: true\`).`,
        `- \`save_workspace_resource\` binds the saved asset to the project by default (\`bindToProject: true\`) and returns its canonical \`res://...\` URI (plus \`expandedHtml\` for \`component\` and \`iconUris\` for \`icon-pack\`), so you can immediately reference that \`res://...\` URI in \`write_html\`, \`patch_html\`, \`create_design_system\`, or \`save_brand_kit\` within the SAME turn.`,
        `- When the user asks to assemble, package, or update a Workspace Brand Kit combining a Design System and workspace resources, call \`save_brand_kit\` (\`name\`, \`description\`, \`designSystemSlug\`, \`resourceUris\`, \`isDefault\`, \`bindToProject\`).`,
      ].join('\n'),
      crossStageHandoffRules,
    ]
      .filter(Boolean)
      .join('\n\n');

    const dynamicSystemPrompt = [
      stage === 'prototype'
        ? `TIME & DATE HYGIENE (Today: ${currentDate.isoDate} / ${currentDate.zhDate}): Prefer clean relative time labels ("今天", "昨天", "本周", "近 7 天", "2 小时前") over calendar dates. NEVER add decorative header/footer date stamps, version badges, or fidelity tags. Only when the product domain genuinely needs an explicit calendar date (e.g. schedule, calendar, booking, invoice), anchor it near ${currentDate.isoDate} — never invent stale past years unless the user explicitly asks for a historical period.`
        : '',
      `Active Project: ${next.name} | Brief: ${next.productGraph.brief}`,
      activeTension
        ? `Selected Product Direction: 「${activeTension.title}」 — ${activeTension.tagline} (Differentiator: ${activeTension.differentiator})`
        : '',
      resolvedDecisions ? `Confirmed Product Features:\n${resolvedDecisions}` : '',
      ideaFullSpecContext,
      prototypeLiveFeedbackContext,
      reversePrototypeDigest ? `REVERSE SYNC SOURCE (STAGE 3 PROTOTYPE STRUCTURE):\n${reversePrototypeDigest}` : '',
      sketchElementIndexContext,
      sketchIsStaleForPrototype
        ? `STALE SKETCH GUARD: Stage 2 (Sketch) predates the latest Stage 1 (Idea) revision and has been bypassed/superseded. Follow the latest Brief, Selected Product Direction, Confirmed Product Features, Design System, and current HTML screens — do NOT follow outdated layouts from the stale Sketch.`
        : stage !== 'idea' && sketchSummary
          ? sketchSummary
          : '',
      stage === 'prototype'
        ? isBlankProject
          ? (() => {
              const configuredArch = normalizePrototypeArchitecture(
                next.productGraph.prototypeConfig?.architecture
              );
              const effectiveArch = resolveEffectivePrototypeArchitecture(
                next.productGraph,
                sketchIsStaleForPrototype ? 0 : sketchScreenCount
              );
              const archLabel =
                configuredArch === 'auto'
                  ? `auto (effective: ${effectiveArch})`
                  : configuredArch;
              return `Project Prototype Status: FRESH BLANK CANVAS (0 existing HTML screens). Preferred Architecture: ${archLabel}.${
                request.previewContext
                  ? ` Live Preview: viewState=${request.previewContext.stateMode || 'populated'}, theme=${request.previewContext.themePolarity || 'auto'}, viewport=${request.previewContext.viewport || 'desktop'}.`
                  : ''
              }`;
            })()
          : (() => {
              const entryFp = resolveEntryScreenFilePath(next);
              const configuredArch = normalizePrototypeArchitecture(
                next.productGraph.prototypeConfig?.architecture
              );
              const effectiveArch = resolveEffectivePrototypeArchitecture(
                next.productGraph,
                sketchIsStaleForPrototype ? 0 : sketchScreenCount
              );
              const archLabel =
                configuredArch === 'auto'
                  ? `auto (effective: ${effectiveArch})`
                  : configuredArch;
              const archMismatchNote =
                configuredArch === 'single-spa' && next.productGraph.screens.length >= 2
                  ? ` [MISMATCH: ${next.productGraph.screens.length} screens currently exist — consolidate into ${entryFp} and delete redundant pages via delete_html when switching/updating to single-spa]`
                  : configuredArch === 'multi-page' && next.productGraph.screens.length === 1
                    ? ' [MISMATCH: only 1 screen exists — split into coordinated .html pages when expanding to multi-page]'
                    : '';
              const screenLines = next.productGraph.screens.map(
                (s) =>
                  `- ${s.filePath}${s.filePath === entryFp ? ' [ENTRY]' : ''} — 「${s.title}」${
                    s.purpose ? ` (${s.purpose})` : ''
                  }`
              );
              const previewInfo = request.previewContext
                ? ` | Live Preview: viewState=${request.previewContext.stateMode || 'populated'}, theme=${request.previewContext.themePolarity || 'auto'}, viewport=${request.previewContext.viewport || 'desktop'}`
                : '';
              return `Active File: ${activeFilePath} | Entry Screen: ${entryFp} | Preferred Architecture: ${archLabel}${archMismatchNote}${previewInfo}\nExisting Screens (${screenLines.length}):\n${screenLines.join('\n')}`;
            })()
        : hasExistingPrototype
          ? `Existing Prototype Screens (read-only from ${STAGE_META[stage].shortTitle}): ${next.productGraph.screens.map((s) => `${s.filePath} (${s.title})`).join(', ')}`
          : '',
      stage === 'prototype' && workspaceBrandAssets.length > 0
        ? formatBrandAssetsForAgentPrompt(workspaceBrandAssets)
        : '',
      (() => {
        const activeDsCatalogItem =
          assetCatalog?.designSystems.find((d) => d.slug === next.productGraph.designSystemSlug) ||
          null;
        return buildProgressiveResourceAgentPrompt({
          project: next,
          stage,
          resources: workspaceResources,
          brandKits: workspaceBrandKits,
          activeDesignSystem: activeDsCatalogItem,
          contextRefs: request.contextRefs,
        }).combinedPrompt;
      })(),
      stageSpecificRules,
    ]
      .filter(Boolean)
      .join('\n\n');

    const systemPrompt = [staticSystemPrompt, dynamicSystemPrompt].filter(Boolean).join('\n\n');

    const userParts: Array<{ type: 'text'; text: string } | { type: 'image'; image: string }> = [
      {
        type: 'text',
        text: [
          `User instruction: ${request.prompt}`,
          request.quotedContext ? `Quoted Context / Pin Comment:\n${request.quotedContext}` : '',
          contextNote,
          request.annotation
            ? `Visual Annotation Overlay (${request.annotation.tool}): ${request.annotation.note} | Normalized Bounds: ${JSON.stringify(request.annotation.bounds)}`
            : '',
          targetedDomNote,
          visionDegradeNotice ? `System Notice: ${visionDegradeNotice}` : '',
          stage === 'prototype' && currentHtml
            ? formatCurrentHtmlForPrompt(
                activeFilePath,
                dehydrateBrandAssetDataUrlsForPrompt(currentHtml, workspaceBrandAssets),
                48000
              )
            : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ];

    if (resolvedModel.visionSupported) {
      if (request.sketchPngBase64) {
        userParts.push({ type: 'image', image: request.sketchPngBase64 });
      }
      if (request.annotation?.screenshotBase64) {
        userParts.push({ type: 'image', image: request.annotation.screenshotBase64 });
      }
      if (request.referenceImages && request.referenceImages.length > 0) {
        for (const img of request.referenceImages.slice(0, 3)) {
          if (img.dataUrl) {
            userParts.push({ type: 'image', image: img.dataUrl });
          }
        }
      }
    }

    const historyMessages = buildConversationHistory(next.messages, stage, 12);

    const buildTools = () => {
      const allTools = {
          update_product_graph: tool({
            description:
              'Update the Living Product Graph during Idea stage: rename projectName, refine brief, switch designSystemSlug, update or select tensionCards/activeTensionId, or toggle Step 03 selectedScopeIds without rebuilding the whole card.',
            parameters: z.object({
              projectName: z.string().optional().describe('Updated concise project title'),
              brief: z.string().optional(),
              designSystemSlug: z
                .string()
                .optional()
                .describe('Valid design system slug from Available Design System Slugs'),
              tensionCards: z
                .array(
                  z.object({
                    id: z.string(),
                    title: z.string(),
                    tagline: z.string(),
                    persona: z.string(),
                    differentiator: z.string(),
                    accentHint: z
                      .string()
                      .optional()
                      .describe(
                        'Hex accent color matching this direction and its recommendedDesignSystem (e.g. #1ed760, #0070f3, #ff6363, #c96442)'
                      ),
                    recommendedDesignSystem: z
                      .string()
                      .optional()
                      .describe(
                        'Best-fit slug from Available Design System Slugs matching this direction polarity and domain'
                      ),
                  })
                )
                .optional(),
              activeTensionId: z.string().optional(),
              selectedScopeIds: z
                .array(z.string())
                .optional()
                .describe('Option IDs from Current Step 03 Product Feature Checklist to check/select'),
            }),
            execute: async ({
              projectName,
              brief,
              designSystemSlug,
              tensionCards,
              activeTensionId,
              selectedScopeIds,
            }) => {
              return runToolStep(
                'update_product_graph',
                '更新想法方案与产品图谱',
                async () => {
                  const hasIdeaCoreMutation = Boolean(
                    brief ||
                      (tensionCards && tensionCards.length > 0) ||
                      activeTensionId ||
                      (selectedScopeIds && selectedScopeIds.length > 0)
                  );
                  let matchedDs: { slug: string; name: string } | null = null;
                  if (designSystemSlug && designSystemSlug.trim()) {
                    matchedDs = await resolveValidDesignSystemSlug(
                      designSystemSlug,
                      next.workspaceId
                    );
                    if (!matchedDs) {
                      const catalog =
                        latestCatalogForResponse ||
                        assetCatalog ||
                        (await loadAssetCatalog(next.workspaceId).catch(() => null));
                      const allSystems = catalog?.designSystems || [];
                      const builtInSuggestions = allSystems.filter((d) => !d.isCustom);
                      const customSuggestions = allSystems.filter((d) => Boolean(d.isCustom));
                      const suggestions = [
                        ...builtInSuggestions.slice(0, 20),
                        ...customSuggestions.slice(0, 4),
                      ]
                        .map((d) => d.slug)
                        .join(', ');
                      return {
                        ok: false,
                        error: `Unknown designSystemSlug "${designSystemSlug}". Pick an existing slug (${suggestions}) or call create_design_system to create a brand-new custom visual design system.`,
                      };
                    }
                  }

                  const prevDsBeforeGraphUpdate = next.productGraph.designSystemSlug;
                  if (hasIdeaCoreMutation) {
                    next.stageSync = prepareStageSyncBeforeIdeaMutation(next);
                  }
                  if (matchedDs && matchedDs.slug !== next.productGraph.designSystemSlug) {
                    next.stageSync = prepareStageSyncBeforeDesignSystemMutation(
                      next,
                      matchedDs.slug
                    );
                  }

                  const changedParts: string[] = [];
                  if (projectName && projectName.trim()) {
                    next.name = projectName.trim().slice(0, 60);
                    changedParts.push(`项目名称「${next.name}」`);
                  }
                  if (brief) {
                    next.productGraph.brief = brief;
                    changedParts.push('产品简报');
                  }
                  if (matchedDs) {
                    next.productGraph.designSystemSlug = matchedDs.slug;
                    next.productGraph.designSystemLocked = true;
                    next.productGraph.tweaks = {
                      densityScale: next.productGraph.tweaks.densityScale,
                      fontMood: 'design-system',
                      darkMode: false,
                      themePolarity: 'auto',
                    };
                    changedParts.push(`设计规范「${matchedDs.name}」`);
                  }
                  if (tensionCards && tensionCards.length > 0) {
                    const catalogForCards =
                      latestCatalogForResponse ||
                      assetCatalog ||
                      (await loadAssetCatalog(next.workspaceId).catch(() => null));
                    const normalizedCards: TensionCard[] = tensionCards.map((card) => {
                      const rawRec = (card.recommendedDesignSystem || '').trim();
                      const rawAccent = (card.accentHint || '').trim();
                      if (!rawRec || !catalogForCards) {
                        return {
                          ...card,
                          accentHint: rawAccent,
                          recommendedDesignSystem: rawRec,
                        };
                      }
                      const lowered = rawRec.toLowerCase();
                      const matched =
                        catalogForCards.designSystems.find(
                          (d) => d.slug.toLowerCase() === lowered
                        ) ||
                        catalogForCards.designSystems.find(
                          (d) => d.name.trim().toLowerCase() === lowered
                        );
                      return {
                        ...card,
                        accentHint: rawAccent || matched?.swatch?.accent || '',
                        recommendedDesignSystem: matched ? matched.slug : rawRec,
                      };
                    });
                    const prevActive = next.productGraph.activeTensionId;
                    const prevStillExists = normalizedCards.some((t) => t.id === prevActive);
                    next.productGraph.tensionCards = normalizedCards;
                    next.productGraph.activeTensionId =
                      activeTensionId && normalizedCards.some((t) => t.id === activeTensionId)
                        ? activeTensionId
                        : prevStillExists
                          ? prevActive
                          : normalizedCards[0].id;
                    changedParts.push('产品方向');
                  } else if (activeTensionId) {
                    const selectedCard = next.productGraph.tensionCards.find(
                      (t) => t.id === activeTensionId
                    );
                    if (selectedCard) {
                      const prevTensionId = next.productGraph.activeTensionId;
                      next.productGraph.activeTensionId = activeTensionId;
                      changedParts.push('主方向选择');
                      if (
                        !matchedDs &&
                        !next.productGraph.designSystemLocked &&
                        prevTensionId !== activeTensionId &&
                        selectedCard.recommendedDesignSystem
                      ) {
                        const autoRec = await resolveValidDesignSystemSlug(
                          selectedCard.recommendedDesignSystem,
                          next.workspaceId
                        );
                        if (autoRec && autoRec.slug !== next.productGraph.designSystemSlug) {
                          next.stageSync = prepareStageSyncBeforeDesignSystemMutation(
                            next,
                            autoRec.slug
                          );
                          next.productGraph.designSystemSlug = autoRec.slug;
                          next.productGraph.tweaks = {
                            densityScale: next.productGraph.tweaks.densityScale,
                            fontMood: 'design-system',
                            darkMode: false,
                            themePolarity: 'auto',
                          };
                          changedParts.push(`推荐规范「${autoRec.name}」`);
                        }
                      }
                    }
                  }
                  if (selectedScopeIds && selectedScopeIds.length > 0) {
                    const activeScopeSurface = getEffectiveIdeaScope(next.productGraph).surface;
                    if (activeScopeSurface) {
                      const validOptionIds = new Set(activeScopeSurface.options.map((o) => o.id));
                      const filtered = selectedScopeIds.filter((id) => validOptionIds.has(id));
                      if (filtered.length > 0) {
                        activeScopeSurface.resolvedValue = filtered;
                        changedParts.push(`产品功能（${filtered.length} 项）`);
                      } else {
                        return {
                          ok: false,
                          error: `None of selectedScopeIds matched Step 03 options (${Array.from(validOptionIds).join(', ')}).`,
                        };
                      }
                    }
                  }

                  if (
                    request.syncSource === 'prototype-to-idea' ||
                    request.syncSource === 'prototype-to-idea-and-sketch'
                  ) {
                    next.stageSync = markReverseSyncedFromPrototype(next, 'idea');
                  }
                  let switchedDsContracts: string | undefined;
                  let switchedDsTokensCss: string | undefined;
                  if (next.productGraph.designSystemSlug !== prevDsBeforeGraphUpdate) {
                    const activeDsItemNow = resolveCurrentActiveDesignSystemItem();
                    const dsLinks = activeDsItemNow?.linkedResources;
                    if (dsLinks) {
                      const candidateUris = [
                        dsLinks.fontDisplayUri,
                        dsLinks.fontBodyUri,
                        dsLinks.fontMonoUri,
                        dsLinks.logoUri,
                        ...(dsLinks.iconPackUris || []),
                      ].filter((u): u is string => Boolean(u));
                      const resolvedToPin = candidateUris
                        .map((u) => resolveWorkspaceResourceByUri(u, workspaceResources)?.resource)
                        .filter((r): r is WorkspaceResourceRecord => Boolean(r));
                      if (resolvedToPin.length > 0) {
                        pinResourcesIntoProjectLock(next, resolvedToPin);
                      }
                    }
                    const refreshedContracts = buildProgressiveResourceAgentPrompt({
                      project: next,
                      stage,
                      resources: workspaceResources,
                      brandKits: workspaceBrandKits,
                      activeDesignSystem: activeDsItemNow,
                    });
                    const combined = [
                      refreshedContracts.tier1Prompt,
                      refreshedContracts.reviewChecklistPrompt,
                    ]
                      .filter(Boolean)
                      .join('\n\n');
                    if (combined) switchedDsContracts = combined;
                    const switchedBundle = await loadDesignSystemBundle(
                      next.productGraph.designSystemSlug,
                      next.workspaceId
                    ).catch(() => null);
                    if (switchedBundle?.tokensCss) {
                      switchedDsTokensCss = distillTokensCssForPrompt(
                        switchedBundle.tokensCss,
                        2400
                      );
                    }
                  }

                  actionsTaken.push(
                    changedParts.length > 0
                      ? `更新${changedParts.join('、')}`
                      : '更新产品定位与机会张力卡'
                  );
                  emit({ type: 'project_update', project: next });
                  const ideaCopyToLint = [
                    projectName || '',
                    brief || '',
                    ...(tensionCards || []).map(
                      (c) => `${c.title} ${c.tagline} ${c.persona} ${c.differentiator}`
                    ),
                  ]
                    .filter(Boolean)
                    .join('\n');
                  const glossaryAudit = lintGlossaryForbiddenTerms({
                    content: ideaCopyToLint,
                    tier1Resources: getActiveTier1Resources(),
                    locale: runLocale,
                  });
                  return {
                    ok: true,
                    projectName: next.name,
                    designSystemSlug: next.productGraph.designSystemSlug,
                    tensionCount: next.productGraph.tensionCards.length,
                    activeTensionId: next.productGraph.activeTensionId,
                    ...(switchedDsContracts ? { mountedResourceContracts: switchedDsContracts } : {}),
                    ...(switchedDsTokensCss
                      ? { appliedDesignSystemTokensCss: switchedDsTokensCss }
                      : {}),
                    ...(glossaryAudit.warnings.length > 0
                      ? {
                          warnings: glossaryAudit.warnings,
                          actionRequired:
                            'Detected forbidden brand glossary terms in Step 01/02 copy (see warnings). Call update_product_graph right now to replace them with preferred brand terminology.',
                        }
                      : {}),
                  };
                }
              );
            },
          }),
          create_design_system: tool({
            description:
              'Create and persist a new custom visual design system (DESIGN.md, tokens.css, and live component specimen preview) directly into Step 04 of the Right Idea canvas and workspace catalog, and apply it to the current project by default. Supports either authoring from tokens/brief OR extracting automatically from a live website via `sourceUrl` (optionally saving extracted logo/icons/font into a Brand Kit via `saveAsBrandKit`).',
            parameters: z.object({
              sourceUrl: z
                .string()
                .nullish()
                .describe('Optional live website URL (http:// or https://, e.g. https://linear.app). When provided, fetches and analyzes the website HTML/CSS to extract its real visual palette, typography, and radii automatically.'),
              saveAsBrandKit: z
                .boolean()
                .nullish()
                .describe('When sourceUrl is provided: set true to also extract and save detected website logo SVG, icon pack, and webfont into the Workspace Resource Library as a Brand Kit'),
              name: z
                .string()
                .nullish()
                .describe('Concise, domain-appropriate display name for the new visual design system (optional when sourceUrl is provided)'),
              slugHint: z
                .string()
                .nullish()
                .describe('Optional short lowercase ASCII kebab-case slug hint derived from the system name'),
              category: z
                .string()
                .nullish()
                .describe(
                  runLocale === 'en'
                    ? 'Canonical category label: AI & Dev | Enterprise & SaaS | Fintech & Commerce | Consumer & Content | Design & Publishing | Minimal & Structural | Avant-Garde & Craft | Custom Brand (or custom short label)'
                    : 'Canonical category label: AI 与开发 | 效率与企业 | 金融与商业 | 消费与内容 | 设计与出版 | 极简与结构 | 质感与先锋 | 品牌定制 (or custom short label)'
                ),
              description: z
                .string()
                .nullish()
                .describe(
                  runLocale === 'en'
                    ? '1–2 sentence English description of the palette mood, typography, and visual tone'
                    : '1–2 sentence Chinese description of the palette mood, typography, and visual tone'
                ),
              styleMood: z
                .string()
                .nullish()
                .describe('Visual temperament: minimal | editorial | bold | dark | soft (default minimal)'),
              accentColor: z
                .string()
                .nullish()
                .describe('Primary accent CSS hex color for key actions and active highlights, tailored to the user brief'),
              bgColor: z
                .string()
                .nullish()
                .describe('Primary canvas background CSS hex color (light or dark), tailored to the user brief'),
              surfaceColor: z
                .string()
                .nullish()
                .describe('Card / elevated surface CSS hex color harmonizing with bgColor'),
              inkColor: z
                .string()
                .nullish()
                .describe('Primary ink/text CSS hex color with strong contrast against bgColor'),
              mutedColor: z
                .string()
                .nullish()
                .describe('Secondary muted text CSS hex color with readable contrast against bgColor'),
              borderColor: z
                .string()
                .nullish()
                .describe('Subtle hairline border CSS color (hex or rgba)'),
              accentOnColor: z
                .string()
                .nullish()
                .describe('Text color placed on accentColor (auto-computed for contrast if omitted)'),
              radiusPx: optionalRadiusPxSchema.describe(
                'Base component/card border radius in pixels (0–32), matching the visual temperament'
              ),
              fontDisplay: z
                .string()
                .nullish()
                .describe('Optional CSS font-family stack for headings'),
              fontBody: z
                .string()
                .nullish()
                .describe('Optional CSS font-family stack for body copy'),
              fontMono: z
                .string()
                .nullish()
                .describe('Optional CSS font-family stack for monospace/code'),
              linkedResources: z
                .object({
                  fontDisplayUri: z.string().optional().describe('Optional workspace custom heading font URI e.g. res://font/brand-display'),
                  fontBodyUri: z.string().optional().describe('Optional workspace custom body font URI e.g. res://font/brand-sans'),
                  fontMonoUri: z.string().optional().describe('Optional workspace custom monospace font URI'),
                  logoUri: z.string().optional().describe('Optional workspace official logo URI e.g. res://vector/brand-logo'),
                  iconPackUris: z.array(z.string()).optional().describe('Optional workspace icon-pack URIs e.g. ["res://icon-pack/shop"]'),
                  brandKitId: z.string().optional(),
                })
                .nullish()
                .describe('Optional bindings linking existing workspace fonts, dual-polarity logos, and icon packs directly into this design system'),
              designMd: z
                .string()
                .nullish()
                .describe(
                  runLocale === 'en'
                    ? 'Complete practical English DESIGN.md specification detailing color tokens (--bg, --surface, --fg, --muted, --accent), typography scale, radii, core controls, and states'
                    : 'Complete practical Chinese DESIGN.md specification detailing color tokens (--bg, --surface, --fg, --muted, --accent), typography scale, radii, core controls, and states'
                ),
              applyToProject: z
                .boolean()
                .nullish()
                .describe('Set true (default) to immediately apply this new design system in Step 04; set false only when user wants to add an option without switching'),
            }),
            execute: async (input) => {
              const sourceUrl = (input.sourceUrl || '').trim();
              if (sourceUrl) {
                const targetLabel = sourceUrl.slice(0, 64);
                const inferredBrandKit =
                  input.saveAsBrandKit ??
                  /brand\s*kit|品牌套[装件]|资源库|提取品牌资源|save\s+as\s+kit/i.test(
                    request.prompt || ''
                  );
                return runToolStep(
                  'create_design_system',
                  `从网址提炼设计规范（${targetLabel}）`,
                  () =>
                    executeExtractDesignSystemFromUrlTool(
                      next,
                      {
                        url: sourceUrl,
                        name: input.name,
                        category: input.category,
                        saveAsBrandKit: inferredBrandKit,
                        applyToProject: input.applyToProject,
                        locale: runLocale,
                      },
                      {
                        emit,
                        actionsTaken,
                        workspaceResources,
                        workspaceBrandKits,
                        onCatalogUpdated: (catalog, created) => {
                          latestCatalogForResponse = catalog;
                          createdDesignSystems.push(created);
                        },
                        onResourcesCreated: ({ resources: newRes, brandKit: newKit }) => {
                          resourcesMutatedThisRun = true;
                          if (newRes.length > 0) {
                            const existingIds = new Set(workspaceResources.map((r) => r.id));
                            const fresh = newRes.filter((r) => !existingIds.has(r.id));
                            workspaceResources = [...fresh, ...workspaceResources];
                            createdResourceCountThisRun += fresh.length;
                          }
                          if (newKit) {
                            workspaceBrandKits = [
                              newKit,
                              ...workspaceBrandKits.filter((k) => k.id !== newKit.id),
                            ];
                            createdBrandKitIdThisRun = newKit.id;
                          }
                        },
                      }
                    ),
                  targetLabel,
                  (res) => (res.ok ? `已从网址提炼设计规范「${res.name}」` : undefined)
                );
              }
              const displayName =
                (input.name || '').trim().slice(0, 32) ||
                (runLocale === 'en' ? 'Custom Design System' : '自定义规范');
              return runToolStep(
                'create_design_system',
                `新建视觉设计规范「${displayName}」`,
                () =>
                  executeCreateDesignSystemTool(
                    next,
                    {
                      ...input,
                      name: (input.name || '').trim() || displayName,
                      locale: runLocale,
                    },
                    {
                      emit,
                      actionsTaken,
                      workspaceResources,
                      workspaceBrandKits,
                      onCatalogUpdated: (catalog, created) => {
                        latestCatalogForResponse = catalog;
                        createdDesignSystems.push(created);
                      },
                    }
                  ),
                input.accentColor || undefined
              );
            },
          }),
          update_design_system: tool({
            description:
              'Update an existing custom (user/AI-created) visual design system in-place by its slug or display name (only works for workspace custom-* design systems; built-in systems are read-only — call create_design_system to create a new custom variant).',
            parameters: z.object({
              slug: z
                .string()
                .describe('Exact slug or display name of an existing custom design system in this workspace'),
              name: z.string().nullish(),
              category: z.string().nullish(),
              description: z.string().nullish(),
              styleMood: z
                .string()
                .nullish()
                .describe('Visual temperament: minimal | editorial | bold | dark | soft'),
              accentColor: z.string().nullish(),
              bgColor: z.string().nullish(),
              surfaceColor: z.string().nullish(),
              inkColor: z.string().nullish(),
              mutedColor: z.string().nullish(),
              borderColor: z.string().nullish(),
              accentOnColor: z.string().nullish(),
              radiusPx: optionalRadiusPxSchema.describe(
                'Updated base border radius in pixels (0–32), e.g. 8'
              ),
              fontDisplay: z.string().nullish(),
              fontBody: z.string().nullish(),
              fontMono: z.string().nullish(),
              linkedResources: z
                .object({
                  fontDisplayUri: z.string().optional(),
                  fontBodyUri: z.string().optional(),
                  fontMonoUri: z.string().optional(),
                  logoUri: z.string().optional(),
                  iconPackUris: z.array(z.string()).optional(),
                  brandKitId: z.string().optional(),
                })
                .nullish()
                .describe('Optional updated workspace font / logo / icon-pack resource bindings'),
              designMd: z
                .string()
                .nullish()
                .describe('Updated DESIGN.md markdown specification so DESIGN.md stays aligned with token changes'),
              applyToProject: z
                .boolean()
                .nullish()
                .describe('Set true to also switch the active project to this updated custom design system'),
            }),
            execute: async (input) => {
              const lookupKey = (input.slug || '').trim().toLowerCase();
              const knownCatalog = latestCatalogForResponse || assetCatalog;
              const knownDs = knownCatalog?.designSystems.find(
                (d) => d.slug.toLowerCase() === lookupKey || d.name.trim().toLowerCase() === lookupKey
              );
              const fallbackSlugLabel = /^custom-/i.test(input.slug.trim())
                ? ''
                : input.slug.trim();
              const initialLabelName =
                input.name?.trim() || knownDs?.name || fallbackSlugLabel || '自定义规范';
              return runToolStep(
                'update_design_system',
                `更新自定义视觉规范「${initialLabelName}」`,
                () =>
                  executeUpdateDesignSystemTool(next, input, {
                    emit,
                    actionsTaken,
                    workspaceResources,
                    workspaceBrandKits,
                    onCatalogUpdated: (catalog) => {
                      latestCatalogForResponse = catalog;
                    },
                  }),
                initialLabelName,
                (res) => (res.ok ? `更新自定义视觉规范「${res.name}」` : undefined)
              );
            },
          }),
          generate_wireframe_sketch: tool({
            description:
              `Architect a custom freeform low-fidelity wireframe directly on the Excalidraw Sketch canvas. Supports native Excalidraw styling (strokeStyle dashed/dotted/solid, strokeWidth, fillStyle hachure/cross-hatch/solid, roughness, fontFamily hand/sans/mono, textAlign, verticalAlign, textColor, opacity, multi-point polylines/arrows), up to ${MAX_AGENT_SKETCH_ELEMENTS} elements per call, and mode="append" to add extra screens/annotations without overwriting existing elements.`,
            parameters: buildGenerateWireframeSketchParameters(runLocale),
            execute: async ({ label, mode = 'replace', syncedWithUpstream, elements: rawElements }) => {
              const isAppend = mode === 'append';
              return runToolStep(
                'generate_wireframe_sketch',
                isAppend
                  ? `追加线框元素（+${rawElements.length} 个）`
                  : `绘制线框草图（${rawElements.length} 个元素）`,
                async () => {
                  const built = buildGeneratedSketchScene({
                    rawElements,
                    templateSlug: resolvedSketchStyleSlug,
                    mode,
                    existingSceneJson: isAppend ? next.sketchSceneJson : undefined,
                  });
                  if (built.addedCount === 0) {
                    return {
                      ok: false as const,
                      error:
                        'No valid wireframe elements remained after sanitization (empty or metadata-only stamps were stripped). Supply genuine product UI shapes and labels.',
                    };
                  }
                  const sceneJson = built.sceneJson;
                  next.stageSync = prepareStageSyncBeforeSketchMutation(next, sceneJson);
                  const prevVerLen = next.versions.length;
                  const parentBeforeBackup = resolveParentVersionId(
                    next,
                    'excalidraw_scene',
                    'sketch.excalidraw.json'
                  );
                  const branchName = resolveActiveBranchName(
                    next,
                    'excalidraw_scene',
                    'sketch.excalidraw.json',
                    'sketch'
                  );
                  next.versions = ensureSnapshotBeforeOverwrite(
                    next,
                    { kind: 'excalidraw_scene' },
                    undefined,
                    actor,
                    runLocale
                  );
                  next.sketchSceneJson = sceneJson;
                  // Clear Idea->Sketch drift on initial generation, explicit Idea sync, or chat-confirmed upstream sync
                  if (
                    request.syncSource === 'prototype-to-sketch' ||
                    request.syncSource === 'prototype-to-idea-and-sketch'
                  ) {
                    next.stageSync = markReverseSyncedFromPrototype(next, 'sketch');
                  } else if (
                    request.syncSource === 'idea' ||
                    request.syncSource === 'initial' ||
                    !hadSketchBefore ||
                    Boolean(syncedWithUpstream)
                  ) {
                    next.stageSync = markSketchSyncedWithIdea(next);
                  }
                  const newSketchVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
                  next.versions.push({
                    id: newSketchVerId,
                    projectId: next.id,
                    parentVersionId:
                      next.versions.length > prevVerLen
                        ? next.versions[next.versions.length - 1]?.id ?? parentBeforeBackup
                        : parentBeforeBackup,
                    branchName,
                    stage: 'sketch',
                    kind: 'excalidraw_scene',
                    filePath: 'sketch.excalidraw.json',
                    label:
                      label ||
                      (runLocale === 'en'
                        ? isAppend
                          ? 'Appended wireframe elements'
                          : 'Wireframe sketch'
                        : isAppend
                          ? '追加线框元素'
                          : '线框草图'),
                    content: sceneJson,
                    createdAt: new Date().toISOString(),
                    ...versionActorFields,
                  });
                  next.activeVersionByKey = {
                    ...(next.activeVersionByKey || {}),
                    [getArtifactVersionKey('excalidraw_scene', 'sketch.excalidraw.json')]: newSketchVerId,
                  };
                  actionsTaken.push(
                    isAppend
                      ? `追加线框元素（+${built.addedCount}，共 ${built.semanticCount} 个）`
                      : `绘制线框草图（${built.semanticCount} 个元素）`
                  );
                  emit({ type: 'project_update', project: next });
                  const sketchCopy = rawElements
                    .map((el) => `${el.label || ''} ${el.text || ''}`.trim())
                    .filter(Boolean)
                    .join('\n');
                  const glossaryAudit = lintGlossaryForbiddenTerms({
                    content: sketchCopy,
                    tier1Resources: getActiveTier1Resources(),
                    locale: runLocale,
                  });
                  return {
                    ok: true as const,
                    mode: built.mode,
                    addedCount: built.addedCount,
                    elementCount: built.semanticCount,
                    ...(built.truncatedCount > 0
                      ? { truncatedCount: built.truncatedCount, warning: built.warning }
                      : {}),
                    ...(glossaryAudit.warnings.length > 0
                      ? {
                          warnings: glossaryAudit.warnings,
                          actionRequired:
                            'Detected forbidden brand glossary terms in wireframe labels (see warnings). Call patch_sketch_elements right now to replace them with preferred brand terminology.',
                        }
                      : {}),
                  };
                },
                resolvedSketchStyleSlug,
                (res) => {
                  if (!res || !res.ok) return undefined;
                  const truncSuffix =
                    'truncatedCount' in res && typeof res.truncatedCount === 'number' && res.truncatedCount > 0
                      ? `，${res.truncatedCount} 个待续画`
                      : '';
                  return res.mode === 'append'
                    ? `追加线框元素（+${res.addedCount}，共 ${res.elementCount} 个${truncSuffix}）`
                    : `绘制线框草图（${res.elementCount} 个元素${truncSuffix}）`;
                }
              );
            },
          }),
          patch_sketch_elements: tool({
            description:
              'Targeted localized update, deletion, addition, or freehand stroke normalization on the Stage 2 Excalidraw wireframe canvas without overwriting unselected elements. Always prefer this tool over generate_wireframe_sketch(mode="replace") when selectedElementIds exist or when refining specific regions of an existing wireframe.',
            parameters: buildPatchSketchElementsParameters(runLocale),
            execute: async ({
              label,
              removeIds,
              update,
              add,
              tidyFreedraw,
              syncedWithUpstream,
            }) => {
              return runToolStep(
                'patch_sketch_elements',
                `局部精修线框（${label || '局部调整'}）`,
                async () => {
                  const patched = applyPatchSketchElements({
                    existingSceneJson: next.sketchSceneJson,
                    templateSlug: resolvedSketchStyleSlug,
                    removeIds,
                    update: (update || []) as PatchSketchElementUpdateItem[],
                    add: (add || []) as AgentSketchInputElement[],
                    tidyFreedraw,
                    selectedElementIds: request.selectedSketchElementIds,
                  });
                  if (!patched.ok) {
                    return {
                      ok: false as const,
                      error: patched.error || 'No sketch elements matched patch parameters.',
                    };
                  }
                  const sceneJson = patched.sceneJson;
                  next.stageSync = prepareStageSyncBeforeSketchMutation(next, sceneJson);
                  const prevVerLen = next.versions.length;
                  const parentBeforeBackup = resolveParentVersionId(
                    next,
                    'excalidraw_scene',
                    'sketch.excalidraw.json'
                  );
                  const branchName = resolveActiveBranchName(
                    next,
                    'excalidraw_scene',
                    'sketch.excalidraw.json',
                    'sketch'
                  );
                  next.versions = ensureSnapshotBeforeOverwrite(
                    next,
                    { kind: 'excalidraw_scene' },
                    undefined,
                    actor,
                    runLocale
                  );
                  next.sketchSceneJson = sceneJson;
                  if (
                    request.syncSource === 'prototype-to-sketch' ||
                    request.syncSource === 'prototype-to-idea-and-sketch'
                  ) {
                    next.stageSync = markReverseSyncedFromPrototype(next, 'sketch');
                  } else if (
                    request.syncSource === 'idea' ||
                    !hadSketchBefore ||
                    Boolean(syncedWithUpstream)
                  ) {
                    next.stageSync = markSketchSyncedWithIdea(next);
                  }
                  const newSketchVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
                  next.versions.push({
                    id: newSketchVerId,
                    projectId: next.id,
                    parentVersionId:
                      next.versions.length > prevVerLen
                        ? next.versions[next.versions.length - 1]?.id ?? parentBeforeBackup
                        : parentBeforeBackup,
                    branchName,
                    stage: 'sketch',
                    kind: 'excalidraw_scene',
                    filePath: 'sketch.excalidraw.json',
                    label:
                      label ||
                      (runLocale === 'en' ? 'Localized wireframe refinement' : '局部精修线框'),
                    content: sceneJson,
                    createdAt: new Date().toISOString(),
                    ...versionActorFields,
                  });
                  next.activeVersionByKey = {
                    ...(next.activeVersionByKey || {}),
                    [getArtifactVersionKey('excalidraw_scene', 'sketch.excalidraw.json')]:
                      newSketchVerId,
                  };
                  const summaryParts: string[] = [];
                  if (patched.updatedCount > 0) summaryParts.push(`更新 ${patched.updatedCount}`);
                  if (patched.addedCount > 0) summaryParts.push(`新增 ${patched.addedCount}`);
                  if (patched.removedCount > 0) summaryParts.push(`移除 ${patched.removedCount}`);
                  if (patched.tidiedStrokeCount > 0)
                    summaryParts.push(`规整手绘 ${patched.tidiedStrokeCount}`);
                  actionsTaken.push(
                    `局部精修线框（${summaryParts.join('、')}，共 ${patched.semanticCount} 个元素）`
                  );
                  emit({ type: 'project_update', project: next });
                  const patchedSketchCopy = [
                    ...(update || []).map((u) => `${u.label || ''} ${u.text || ''}`.trim()),
                    ...(add || []).map((a) => `${a.label || ''} ${a.text || ''}`.trim()),
                  ]
                    .filter(Boolean)
                    .join('\n');
                  const glossaryAudit = lintGlossaryForbiddenTerms({
                    content: patchedSketchCopy,
                    tier1Resources: getActiveTier1Resources(),
                    locale: runLocale,
                  });
                  return {
                    ok: true as const,
                    updatedCount: patched.updatedCount,
                    addedCount: patched.addedCount,
                    removedCount: patched.removedCount,
                    tidiedStrokeCount: patched.tidiedStrokeCount,
                    elementCount: patched.semanticCount,
                    ...(glossaryAudit.warnings.length > 0
                      ? {
                          warnings: glossaryAudit.warnings,
                          actionRequired:
                            'Remaining forbidden brand glossary terms in wireframe patch (see warnings). Replace them via patch_sketch_elements before finishing.',
                        }
                      : {}),
                  };
                }
              );
            },
          }),
          read_html: tool({
            description:
              'Read the HTML source of any existing prototype screen file (supports startLine/endLine pagination and DOM/<script> structure outline for >48KB pages) before patching or cross-linking prototypes.',
            parameters: z.object({
              filePath: z.string().describe('Target screen filename e.g. detail.html or index.html'),
              startLine: z
                .number()
                .int()
                .min(1)
                .optional()
                .describe('Optional 1-indexed start line for paginated reading of large (>48KB) HTML files'),
              endLine: z
                .number()
                .int()
                .min(1)
                .optional()
                .describe('Optional 1-indexed inclusive end line for paginated reading of large (>48KB) HTML files'),
              includeOutline: z
                .boolean()
                .optional()
                .describe('Optional: set true to include full-page DOM landmark & <script> function line index'),
            }),
            execute: async ({ filePath, startLine, endLine, includeOutline }) => {
              const targetPath = normalizeScreenFilePath(filePath) || filePath;
              const lineRangeLabel =
                startLine !== undefined || endLine !== undefined
                  ? `（L${startLine ?? 1}${endLine !== undefined ? `–L${endLine}` : '+'}）`
                  : '';
              return runToolStep(
                'read_html',
                `读取页面源码 ${targetPath}${lineRangeLabel}`,
                async () => {
                  const rawContent = next.files[targetPath];
                  if (typeof rawContent !== 'string') {
                    return {
                      ok: false,
                      error: `File "${targetPath}" not found.`,
                      availableFiles: Object.keys(next.files),
                    };
                  }
                  const content = dehydrateBrandAssetDataUrlsForPrompt(
                    rawContent,
                    workspaceBrandAssets
                  );
                  const sliced = readHtmlSlice(content, {
                    startLine,
                    endLine,
                    maxChars: 48000,
                    includeOutline,
                  });
                  if (!sliced.ok) {
                    return {
                      ok: false,
                      filePath: targetPath,
                      error: sliced.error || 'Invalid read_html line range.',
                      totalLines: sliced.totalLines,
                      length: content.length,
                    };
                  }
                  return {
                    ok: true,
                    filePath: targetPath,
                    length: sliced.length,
                    totalLines: sliced.totalLines,
                    startLine: sliced.startLine,
                    endLine: sliced.endLine,
                    truncated: sliced.truncated,
                    hasMoreAfter: sliced.hasMoreAfter,
                    ...(sliced.nextStartLine !== undefined
                      ? { nextStartLine: sliced.nextStartLine }
                      : {}),
                    html: sliced.html,
                    ...(sliced.outline ? { outline: sliced.outline } : {}),
                    ...(sliced.truncationHint ? { truncationHint: sliced.truncationHint } : {}),
                  };
                },
                targetPath
              );
            },
          }),
          write_html: tool({
            description:
              'Write or create a complete, self-contained, showcase-grade interactive HTML5 prototype screen. Inline JS syntax is automatically verified.',
            parameters: z.object({
              filePath: z.string().describe('Target screen path e.g. index.html or detail.html'),
              title: z.string().optional().describe('Human readable page title'),
              purpose: z
                .string()
                .optional()
                .describe(
                  runLocale === 'en'
                    ? 'Short English description of this screen role'
                    : 'Short Chinese description of this page role'
                ),
              label: z
                .string()
                .describe(
                  runLocale === 'en'
                    ? 'Short English version label describing this change'
                    : 'Short Chinese version label describing this change'
                ),
              html: z.string().describe('Complete valid HTML5 document with full working JS interactivity'),
              syncedWithUpstream: z
                .boolean()
                .optional()
                .describe('Set true when this write incorporates pending Stage 1 (Idea) / Stage 2 (Sketch) changes'),
            }),
            execute: async ({ filePath: rawFilePath, title, purpose, label, html, syncedWithUpstream }) => {
              const filePath = normalizeScreenFilePath(rawFilePath);
              if (!filePath) {
                return {
                  ok: false,
                  error: `Invalid filePath "${rawFilePath}". Must be a safe relative .html path (e.g. index.html or detail.html).`,
                };
              }
              return runToolStep(
                'write_html',
                `写入 ${filePath}（${label}）`,
                async () => {
                  const resolvedHtml = rehydrateBrandAssetUrisInHtml(html, workspaceBrandAssets);
                  const audit = auditPrototypeHtml(
                    resolvedHtml,
                    {
                      ...next.files,
                      [filePath]: resolvedHtml,
                    },
                    {
                      allowExternalAssets: Boolean(
                        next.productGraph.prototypeConfig?.allowExternalAssets
                      ),
                      workspaceResources,
                      tier1Resources: getActiveTier1Resources(),
                      locale: runLocale,
                    }
                  );
                  if (audit.syntaxError) {
                    return {
                      ok: false,
                      error: `${audit.syntaxError}. Fix the JavaScript syntax error and call write_html again.`,
                    };
                  }
                  const finalHtml = audit.sanitizedHtml;
                  const prevVerLen = next.versions.length;
                  const parentBeforeBackup = resolveParentVersionId(next, 'prototype_html', filePath);
                  const branchName = resolveActiveBranchName(next, 'prototype_html', filePath, 'main');
                  next.versions = ensureSnapshotBeforeOverwrite(
                    next,
                    {
                      kind: 'prototype_html',
                      filePath,
                    },
                    undefined,
                    actor,
                    runLocale
                  );
                  if (next.versions.length > prevVerLen) {
                    const backupSnap = next.versions[next.versions.length - 1];
                    if (backupSnap && !backupSnap.resourceLock) {
                      const backupLock = buildSnapshotResourceLock(
                        backupSnap.content,
                        workspaceResources,
                        next.resourceLock
                      );
                      if (backupLock) backupSnap.resourceLock = backupLock;
                    }
                  }
                  if (!isBlankProject && !request.syncSource && !syncedWithUpstream) {
                    next.stageSync = prepareStageSyncBeforePrototypeMutation(next);
                  }
                  next.files[filePath] = finalHtml;
                  const writeSnapshotLock = buildSnapshotResourceLock(
                    finalHtml,
                    workspaceResources,
                    next.resourceLock
                  );
                  if (writeSnapshotLock) {
                    next.resourceLock = {
                      ...(next.resourceLock || {}),
                      ...writeSnapshotLock,
                    };
                  }
                  pruneStaleProjectResourceLocks(
                    next,
                    workspaceResources,
                    workspaceBrandKits,
                    resolveCurrentActiveDesignSystemItem()?.linkedResources
                  );
                  next.activeScreenFilePath = filePath;
                  writtenScreensThisRun.add(filePath);
                  registerOrUpdateScreen(next, filePath, title, purpose);
                  if (isBlankProject || Boolean(request.syncSource) || Boolean(syncedWithUpstream)) {
                    next.stageSync = markPrototypeSynced(next, undefined, {
                      preserveDesignSystemOverride: shouldPreserveDsOverrideOnPartialSync(),
                    });
                  }
                  const cleanWriteLabel =
                    (label || '').trim() ||
                    deriveTurnVersionGroupLabel(request.displayContent, request.prompt, 1, runLocale);
                  if (!primaryIntentLabelByScreen.has(filePath)) {
                    primaryIntentLabelByScreen.set(filePath, cleanWriteLabel);
                  }
                  const primaryWriteLabel =
                    primaryIntentLabelByScreen.get(filePath) || cleanWriteLabel;
                  const writeSelfFixNote =
                    cleanWriteLabel !== primaryWriteLabel ? cleanWriteLabel : undefined;
                  const newHtmlVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
                  next.versions.push({
                    id: newHtmlVerId,
                    projectId: next.id,
                    parentVersionId:
                      next.versions.length > prevVerLen
                        ? next.versions[next.versions.length - 1]?.id ?? parentBeforeBackup
                        : parentBeforeBackup,
                    branchName,
                    stage: 'prototype',
                    kind: 'prototype_html',
                    filePath,
                    label: primaryWriteLabel,
                    ...(writeSelfFixNote ? { note: writeSelfFixNote } : {}),
                    content: finalHtml,
                    ...(writeSnapshotLock ? { resourceLock: writeSnapshotLock } : {}),
                    createdAt: new Date().toISOString(),
                    ...versionActorFields,
                  });
                  next.activeVersionByKey = {
                    ...(next.activeVersionByKey || {}),
                    [getArtifactVersionKey('prototype_html', filePath)]: newHtmlVerId,
                  };
                  finalVersionIdByScreen.set(filePath, newHtmlVerId);
                  actionsTaken.push(`生成/更新 ${filePath}（${label}）`);
                  emit({ type: 'project_update', project: next });
                  const p0Count = audit.antiSlopFindings.filter((f) => f.severity === 'P0').length;
                  const glossaryCount = audit.glossaryViolationCount || 0;
                  const actionRequired =
                    p0Count > 0 && glossaryCount > 0
                      ? `Detected ${p0Count} P0 anti-AI-slop issue(s) and ${glossaryCount} Brand Glossary forbidden-term violation(s). Call patch_html right now to fix them before finishing.`
                      : p0Count > 0
                        ? `Detected ${p0Count} P0 anti-AI-slop issue(s). Call patch_html right now to fix them before finishing.`
                        : glossaryCount > 0
                          ? `Detected ${glossaryCount} Brand Glossary forbidden-term violation(s) (see warnings). Call patch_html right now to replace them with preferred brand terminology before finishing.`
                          : undefined;
                  return {
                    ok: true,
                    filePath,
                    ...(audit.warnings.length > 0 ? { warnings: audit.warnings } : {}),
                    ...(p0Count > 0 ? { antiSlopP0Count: p0Count } : {}),
                    ...(glossaryCount > 0 ? { glossaryViolationCount: glossaryCount } : {}),
                    ...(actionRequired ? { actionRequired } : {}),
                  };
                },
                filePath
              );
            },
          }),
          patch_html: tool({
            description:
              'Apply surgical edits to an existing HTML prototype file: supports whitespace-normalized search/replace, direct element replacement by dataOdId or CSS selector (outer or inner HTML), and atomic multi-edit batches via patches[].',
            parameters: z.object({
              filePath: z.string().describe('Target existing screen filename e.g. index.html'),
              search: z
                .string()
                .optional()
                .describe('Snippet to find in the HTML (supports exact match and whitespace-normalized tolerant match)'),
              replace: z
                .string()
                .optional()
                .describe('Replacement snippet (used with search, dataOdId, or selector)'),
              dataOdId: z
                .string()
                .optional()
                .describe('Target element data-od-id attribute value (e.g. "od-14") to replace directly'),
              selector: z
                .string()
                .optional()
                .describe('Unique CSS selector (e.g. "#checkout-modal", "header.top-nav > .cta-btn") to replace directly'),
              replaceMode: z
                .enum(['outer', 'inner'])
                .optional()
                .describe('For dataOdId / selector edits: "outer" (default) replaces outerHTML; "inner" replaces innerHTML'),
              patches: z
                .array(
                  z.object({
                    search: z.string().optional(),
                    replace: z.string(),
                    dataOdId: z.string().optional(),
                    selector: z.string().optional(),
                    replaceMode: z.enum(['outer', 'inner']).optional(),
                  })
                )
                .optional()
                .describe('Atomic batch of edits applied sequentially; if any patch fails or breaks JS syntax, none are saved'),
              label: z.string(),
              syncedWithUpstream: z
                .boolean()
                .optional()
                .describe('Set true when this patch incorporates pending Stage 1 (Idea) / Stage 2 (Sketch) changes'),
            }),
            execute: async ({
              filePath: rawFilePath,
              search,
              replace,
              dataOdId,
              selector,
              replaceMode,
              patches,
              label,
              syncedWithUpstream,
            }) => {
              const filePath = normalizeScreenFilePath(rawFilePath);
              if (!filePath) {
                return {
                  ok: false,
                  error: `Invalid filePath "${rawFilePath}".`,
                  availableFiles: Object.keys(next.files),
                };
              }
              return runToolStep(
                'patch_html',
                `局部修补 ${filePath}（${label}）`,
                async () => {
                  const existing = next.files[filePath];
                  if (typeof existing !== 'string') {
                    return {
                      ok: false,
                      error: `File "${filePath}" does not exist in this project. Call write_html to create it, or pass one of availableFiles.`,
                      availableFiles: Object.keys(next.files),
                    };
                  }
                  const operations: HtmlPatchOperationItem[] = [];
                  if (
                    (typeof search === 'string' && search.length > 0) ||
                    Boolean(dataOdId && dataOdId.trim()) ||
                    Boolean(selector && selector.trim())
                  ) {
                    operations.push({
                      search,
                      replace,
                      dataOdId,
                      selector,
                      replaceMode,
                    });
                  }
                  if (Array.isArray(patches) && patches.length > 0) {
                    operations.push(...patches);
                  }
                  const normalizedOperations = operations.map((op) => ({
                    ...op,
                    ...(typeof op.search === 'string'
                      ? {
                          search: dehydrateBrandAssetDataUrlsForPrompt(
                            op.search,
                            workspaceBrandAssets
                          ),
                        }
                      : {}),
                    ...(typeof op.selector === 'string'
                      ? {
                          selector: dehydrateBrandAssetDataUrlsForPrompt(
                            op.selector,
                            workspaceBrandAssets
                          ),
                        }
                      : {}),
                  }));
                  const dehydratedExisting = dehydrateBrandAssetDataUrlsForPrompt(
                    existing,
                    workspaceBrandAssets
                  );
                  const patched = applyHtmlPatchOperations(
                    dehydratedExisting,
                    normalizedOperations
                  );
                  if (!patched.ok) {
                    return {
                      ok: false,
                      ...(patched.failedPatchIndex !== undefined
                        ? { failedPatchIndex: patched.failedPatchIndex }
                        : {}),
                      error:
                        patched.error ||
                        'Target snippet or element not found; call read_html to inspect current source and retry.',
                    };
                  }
                  const rehydratedPatchedHtml = rehydrateBrandAssetUrisInHtml(
                    patched.html,
                    workspaceBrandAssets
                  );
                  const audit = auditPrototypeHtml(
                    rehydratedPatchedHtml,
                    {
                      ...next.files,
                      [filePath]: rehydratedPatchedHtml,
                    },
                    {
                      allowExternalAssets: Boolean(
                        next.productGraph.prototypeConfig?.allowExternalAssets
                      ),
                      workspaceResources,
                      tier1Resources: getActiveTier1Resources(),
                      locale: runLocale,
                    }
                  );
                  if (audit.syntaxError) {
                    return {
                      ok: false,
                      error: `Patch introduced ${audit.syntaxError}. Fix the replacement snippet and retry.`,
                    };
                  }
                  const prevVerLen = next.versions.length;
                  const parentBeforeBackup = resolveParentVersionId(next, 'prototype_html', filePath);
                  const branchName = resolveActiveBranchName(next, 'prototype_html', filePath, 'main');
                  next.versions = ensureSnapshotBeforeOverwrite(
                    next,
                    {
                      kind: 'prototype_html',
                      filePath,
                    },
                    undefined,
                    actor,
                    runLocale
                  );
                  if (next.versions.length > prevVerLen) {
                    const backupSnap = next.versions[next.versions.length - 1];
                    if (backupSnap && !backupSnap.resourceLock) {
                      const backupLock = buildSnapshotResourceLock(
                        backupSnap.content,
                        workspaceResources,
                        next.resourceLock
                      );
                      if (backupLock) backupSnap.resourceLock = backupLock;
                    }
                  }
                  if (!isBlankProject && !request.syncSource && !syncedWithUpstream) {
                    next.stageSync = prepareStageSyncBeforePrototypeMutation(next);
                  }
                  next.files[filePath] = audit.sanitizedHtml;
                  const patchSnapshotLock = buildSnapshotResourceLock(
                    audit.sanitizedHtml,
                    workspaceResources,
                    next.resourceLock
                  );
                  if (patchSnapshotLock) {
                    next.resourceLock = {
                      ...(next.resourceLock || {}),
                      ...patchSnapshotLock,
                    };
                  }
                  pruneStaleProjectResourceLocks(
                    next,
                    workspaceResources,
                    workspaceBrandKits,
                    resolveCurrentActiveDesignSystemItem()?.linkedResources
                  );
                  writtenScreensThisRun.add(filePath);
                  if (isBlankProject || Boolean(request.syncSource) || Boolean(syncedWithUpstream)) {
                    next.stageSync = markPrototypeSynced(next, undefined, {
                      preserveDesignSystemOverride: shouldPreserveDsOverrideOnPartialSync(),
                    });
                  }
                  const cleanPatchLabel =
                    (label || '').trim() ||
                    deriveTurnVersionGroupLabel(request.displayContent, request.prompt, 1, runLocale);
                  if (!primaryIntentLabelByScreen.has(filePath)) {
                    primaryIntentLabelByScreen.set(filePath, cleanPatchLabel);
                  }
                  const primaryPatchLabel =
                    primaryIntentLabelByScreen.get(filePath) || cleanPatchLabel;
                  const patchSelfFixNote =
                    cleanPatchLabel !== primaryPatchLabel ? cleanPatchLabel : undefined;
                  const newPatchVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
                  next.versions.push({
                    id: newPatchVerId,
                    projectId: next.id,
                    parentVersionId:
                      next.versions.length > prevVerLen
                        ? next.versions[next.versions.length - 1]?.id ?? parentBeforeBackup
                        : parentBeforeBackup,
                    branchName,
                    stage: 'prototype',
                    kind: 'prototype_html',
                    filePath,
                    label: primaryPatchLabel,
                    ...(patchSelfFixNote ? { note: patchSelfFixNote } : {}),
                    content: audit.sanitizedHtml,
                    ...(patchSnapshotLock ? { resourceLock: patchSnapshotLock } : {}),
                    createdAt: new Date().toISOString(),
                    ...versionActorFields,
                  });
                  next.activeVersionByKey = {
                    ...(next.activeVersionByKey || {}),
                    [getArtifactVersionKey('prototype_html', filePath)]: newPatchVerId,
                  };
                  finalVersionIdByScreen.set(filePath, newPatchVerId);
                  actionsTaken.push(`局部修补 ${filePath}（${label}）`);
                  emit({ type: 'project_update', project: next });
                  const p0Count = audit.antiSlopFindings.filter((f) => f.severity === 'P0').length;
                  const glossaryCount = audit.glossaryViolationCount || 0;
                  const actionRequired =
                    p0Count > 0 && glossaryCount > 0
                      ? `Remaining ${p0Count} P0 anti-AI-slop issue(s) and ${glossaryCount} Brand Glossary forbidden-term violation(s). Clean them up with patch_html before finishing.`
                      : p0Count > 0
                        ? `Remaining ${p0Count} P0 anti-AI-slop issue(s). Clean them up with patch_html before finishing.`
                        : glossaryCount > 0
                          ? `Remaining ${glossaryCount} Brand Glossary forbidden-term violation(s) (see warnings). Replace them with preferred brand terminology via patch_html before finishing.`
                          : undefined;
                  return {
                    ok: true,
                    filePath,
                    ...(audit.warnings.length > 0 ? { warnings: audit.warnings } : {}),
                    ...(p0Count > 0 ? { antiSlopP0Count: p0Count } : {}),
                    ...(glossaryCount > 0 ? { glossaryViolationCount: glossaryCount } : {}),
                    ...(actionRequired ? { actionRequired } : {}),
                  };
                },
                filePath
              );
            },
          }),
          delete_html: tool({
            description:
              'Delete an existing HTML prototype screen (cannot delete the last remaining screen). Automatically cleans up its comments and screen metadata.',
            parameters: z.object({
              filePath: z.string().describe('Target screen filename to delete e.g. legacy.html'),
              reason: z
                .string()
                .optional()
                .describe(
                  runLocale === 'en'
                    ? 'Short English reason for deleting this screen'
                    : 'Short Chinese reason for deleting this screen'
                ),
            }),
            execute: async ({ filePath: rawFilePath, reason }) => {
              const filePath = normalizeScreenFilePath(rawFilePath) || rawFilePath;
              return runToolStep(
                'delete_html',
                `删除页面 ${filePath}`,
                async () => {
                  const linkScan = scanPrototypeScreenLinks(next.files);
                  const incoming = linkScan.incomingByFile[filePath] || [];
                  const preDeleteSync = prepareStageSyncBeforePrototypeMutation(next);
                  const prevDeleteLock = next.resourceLock;
                  const res = deleteScreenFromProject(next, filePath, {
                    ...(actor ? { actor } : {}),
                    locale: runLocale,
                  });
                  if (!res.deleted) {
                    return {
                      ok: false,
                      error: res.error || `Cannot delete ${filePath}`,
                      availableFiles: Object.keys(next.files),
                    };
                  }
                  if (res.createdBackupSnapshot && res.project.versions.length > 0) {
                    const backupSnap = res.project.versions[res.project.versions.length - 1];
                    if (backupSnap && !backupSnap.resourceLock) {
                      const backupLock = buildSnapshotResourceLock(
                        backupSnap.content,
                        workspaceResources,
                        prevDeleteLock
                      );
                      if (backupLock) backupSnap.resourceLock = backupLock;
                    }
                  }
                  Object.assign(next, res.project);
                  pruneStaleProjectResourceLocks(
                    next,
                    workspaceResources,
                    workspaceBrandKits,
                    resolveCurrentActiveDesignSystemItem()?.linkedResources
                  );
                  if (preDeleteSync) {
                    next.stageSync = preDeleteSync;
                  }
                  writtenScreensThisRun.delete(filePath);
                  finalVersionIdByScreen.delete(filePath);
                  primaryIntentLabelByScreen.delete(filePath);
                  actionsTaken.push(
                    `删除页面 ${filePath}${reason ? `（${reason}）` : ''}`
                  );
                  emit({ type: 'project_update', project: next });
                  return {
                    ok: true,
                    deletedFilePath: filePath,
                    removedCommentsCount: res.removedCommentsCount,
                    remainingFiles: Object.keys(next.files),
                    ...(incoming.length > 0
                      ? {
                          incomingReferencesWarning: `Other screen(s) still link to ${filePath}: ${incoming.join(', ')}. Update or remove those links via patch_html.`,
                        }
                      : {}),
                  };
                },
                filePath
              );
            },
          }),
          rename_screen: tool({
            description:
              'Rename an existing prototype screen title and/or HTML filename. Automatically rewrites all cross-page data-nav-target & <a href> links, comments, versions, and entry screen config.',
            parameters: z.object({
              filePath: z.string().describe('Current screen filename e.g. page-2.html'),
              newFilePath: z
                .string()
                .optional()
                .describe('Optional new relative .html filename e.g. detail.html'),
              newTitle: z
                .string()
                .optional()
                .describe(
                  runLocale === 'en'
                    ? 'Optional new English display title'
                    : 'Optional new Chinese display title'
                ),
              newPurpose: z.string().optional().describe('Optional updated page purpose summary'),
            }),
            execute: async ({ filePath: rawFilePath, newFilePath, newTitle, newPurpose }) => {
              const oldFilePath = normalizeScreenFilePath(rawFilePath) || rawFilePath;
              return runToolStep(
                'rename_screen',
                `重命名页面 ${oldFilePath}${newFilePath ? ` → ${newFilePath}` : newTitle ? `（「${newTitle}」）` : ''}`,
                async () => {
                  const preRenameSync = prepareStageSyncBeforePrototypeMutation(next);
                  const res = rewriteScreenReferencesInProject(next, oldFilePath, {
                    newFilePath,
                    newTitle,
                    newPurpose,
                  });
                  if (res.error) {
                    return {
                      ok: false,
                      error: res.error,
                      availableFiles: Object.keys(next.files),
                    };
                  }
                  Object.assign(next, res.project);
                  pruneStaleProjectResourceLocks(
                    next,
                    workspaceResources,
                    workspaceBrandKits,
                    resolveCurrentActiveDesignSystemItem()?.linkedResources
                  );
                  if (preRenameSync) {
                    next.stageSync = preRenameSync;
                  }
                  if (res.resolvedFilePath !== oldFilePath) {
                    if (writtenScreensThisRun.has(oldFilePath)) {
                      writtenScreensThisRun.delete(oldFilePath);
                      writtenScreensThisRun.add(res.resolvedFilePath);
                    }
                    const trackedVerId = finalVersionIdByScreen.get(oldFilePath);
                    if (trackedVerId) {
                      finalVersionIdByScreen.delete(oldFilePath);
                      finalVersionIdByScreen.set(res.resolvedFilePath, trackedVerId);
                    }
                    const trackedPrimaryLabel = primaryIntentLabelByScreen.get(oldFilePath);
                    if (trackedPrimaryLabel) {
                      primaryIntentLabelByScreen.delete(oldFilePath);
                      primaryIntentLabelByScreen.set(res.resolvedFilePath, trackedPrimaryLabel);
                    }
                  }
                  actionsTaken.push(
                    `重命名页面 ${oldFilePath} → ${res.resolvedFilePath}${newTitle ? `（「${newTitle}」）` : ''}`
                  );
                  emit({ type: 'project_update', project: next });
                  return {
                    ok: true,
                    oldFilePath,
                    filePath: res.resolvedFilePath,
                    rewrittenLinksCount: res.rewrittenLinksCount,
                  };
                },
                oldFilePath
              );
            },
          }),
          reorder_screens: tool({
            description:
              'Reorder prototype screens (syncing Tab, Pages panel, Deck, and Share order) and optionally set the project entry screen.',
            parameters: z.object({
              orderedFilePaths: z
                .array(z.string())
                .min(1)
                .describe('Desired screen order as an array of .html filenames'),
              entryFilePath: z
                .string()
                .optional()
                .describe('Optional entry screen filename opened by default in Preview & Share'),
            }),
            execute: async ({ orderedFilePaths, entryFilePath }) => {
              return runToolStep(
                'reorder_screens',
                `调整页面顺序（${orderedFilePaths.length} 页）`,
                async () => {
                  const updated = reorderProjectScreens(next, orderedFilePaths, entryFilePath);
                  Object.assign(next, updated);
                  actionsTaken.push(
                    `调整页面顺序${entryFilePath ? `（入口页：${resolveEntryScreenFilePath(next)}）` : ''}`
                  );
                  emit({ type: 'project_update', project: next });
                  return {
                    ok: true,
                    screens: next.productGraph.screens.map((s) => ({
                      code: s.code,
                      filePath: s.filePath,
                      title: s.title,
                    })),
                    entryFilePath: resolveEntryScreenFilePath(next),
                  };
                }
              );
            },
          }),
          set_prototype_architecture: tool({
            description:
              'Update the project prototype page architecture policy ("single-spa" | "multi-page" | "auto") and optional entry screen filename so workspace UI and future turns stay synchronized when switching between single-page SPA and multi-page flows.',
            parameters: z.object({
              architecture: z
                .enum(['auto', 'single-spa', 'multi-page'])
                .describe('Target page architecture: single-spa, multi-page, or auto'),
              entryFilePath: z
                .string()
                .optional()
                .describe('Optional entry screen filename e.g. index.html'),
            }),
            execute: async ({ architecture, entryFilePath }) => {
              const normalizedArch = normalizePrototypeArchitecture(architecture);
              const archLabels = {
                auto: '自动',
                'single-spa': '单文件 SPA',
                'multi-page': '多页面流程',
              } as const;
              return runToolStep(
                'set_prototype_architecture',
                `切换页面架构策略：${archLabels[normalizedArch]}`,
                async () => {
                  const requestedEntry = entryFilePath
                    ? normalizeScreenFilePath(entryFilePath) || entryFilePath
                    : undefined;
                  const existingEntry = next.productGraph.prototypeConfig?.entryFilePath;
                  const requestedMissing = Boolean(requestedEntry && !(requestedEntry in next.files));
                  const resolvedEntry =
                    requestedEntry && requestedEntry in next.files
                      ? requestedEntry
                      : existingEntry && existingEntry in next.files
                        ? existingEntry
                        : Object.keys(next.files).length > 0
                          ? resolveEntryScreenFilePath(next)
                          : undefined;
                  const existingAllowExt =
                    next.productGraph.prototypeConfig?.allowExternalAssets;
                  next.productGraph.prototypeConfig = {
                    architecture: normalizedArch,
                    ...(resolvedEntry ? { entryFilePath: resolvedEntry } : {}),
                    ...(typeof existingAllowExt === 'boolean'
                      ? { allowExternalAssets: existingAllowExt }
                      : {}),
                  };
                  actionsTaken.push(`切换页面架构策略为「${archLabels[normalizedArch]}」`);
                  emit({ type: 'project_update', project: next });
                  return {
                    ok: true,
                    prototypeConfig: next.productGraph.prototypeConfig,
                    existingFiles: Object.keys(next.files),
                    ...(requestedMissing
                      ? {
                          warning: `Requested entryFilePath "${requestedEntry}" does not exist yet in existingFiles; kept "${resolvedEntry || '(unset)'}". Create it with write_html first if you want it as the entry screen.`,
                        }
                      : {}),
                  };
                },
                archLabels[normalizedArch]
              );
            },
          }),
          emit_genui_decision: tool({
            description:
              runLocale === 'en'
                ? 'Emit a structured product feature checklist / decision card (in Idea stage, renders directly in Step 03 Product Features of the Right Idea Spec Sheet). Prefer kind="multi-choice" with 4–5 concrete modules, "Core"/"Optional" tags, and defaultSelected pre-checking the ~3 core modules.'
                : 'Emit a structured product feature checklist / decision card (in Idea stage, renders directly in Step 03「产品功能」of the Right Idea Spec Sheet). Prefer kind="multi-choice" with 4–5 concrete modules, "核心"/"可选" tags, and defaultSelected pre-checking the ~3 core modules so users can check/uncheck modules cleanly.',
            parameters: z.object({
              title: z
                .string()
                .describe(
                  runLocale === 'en'
                    ? 'Concise English title. In Idea stage Step 03, use "Product Features" or a concise domain-specific feature checklist title (avoid "MVP" / "v1" wording).'
                    : 'Concise Chinese title. In Idea stage Step 03, use "产品功能" or a concise domain-specific feature checklist title (avoid "首版" / "范围" / "v1" wording).'
                ),
              description: z.string().optional(),
              kind: z.enum(['choice', 'multi-choice', 'confirmation']),
              defaultSelected: z.array(z.string()).optional(),
              options: z.array(
                z.object({
                  id: z.string(),
                  label: z.string(),
                  description: z.string().optional(),
                  tag: z
                    .string()
                    .optional()
                    .describe(
                      runLocale === 'en'
                        ? 'Short priority badge such as "Core" or "Optional" (avoid "MVP" / "v1" wording).'
                        : 'Short priority badge such as "核心" or "可选" (avoid "首版" / "v1" wording).'
                    ),
                })
              ),
            }),
            execute: async (surface) => {
              const effectiveTitle =
                stage === 'idea' ? sanitizeIdeaFeatureTitle(surface.title) : surface.title;
              const ideaActionLabel = formatIdeaFeatureActionLabel(
                effectiveTitle,
                surface.options.length
              );
              return runToolStep(
                'emit_genui_decision',
                stage === 'idea' ? ideaActionLabel : `推送决策确认卡：${surface.title}`,
                async () => {
                  const defaultSelected =
                    surface.defaultSelected && surface.defaultSelected.length > 0
                      ? surface.defaultSelected
                      : surface.kind === 'multi-choice'
                        ? surface.options.slice(0, Math.min(3, surface.options.length)).map((o) => o.id)
                        : surface.options[0]
                          ? [surface.options[0].id]
                          : [];
                  const normalizedOptions =
                    stage === 'idea'
                      ? surface.options.map((opt) => {
                          const nextTag = sanitizeIdeaFeatureTag(opt.tag);
                          if (nextTag === opt.tag) return opt;
                          const { tag: _removed, ...rest } = opt;
                          return nextTag ? { ...rest, tag: nextTag } : rest;
                        })
                      : surface.options;
                  const newCard = {
                    id: `genui-${Date.now()}`,
                    stage,
                    ...surface,
                    options: normalizedOptions,
                    ...(stage === 'idea' ? { title: effectiveTitle } : {}),
                    defaultSelected,
                  };
                  // In Idea stage, replace prior Idea-stage feature checklist cleanly so stale cards never accumulate
                  if (stage === 'idea') {
                    if (
                      request.syncSource === 'prototype-to-idea' ||
                      request.syncSource === 'prototype-to-idea-and-sketch'
                    ) {
                      next.productGraph.genuiSurfaces = [
                        newCard,
                        ...next.productGraph.genuiSurfaces.filter((s) => (s.stage || 'idea') !== 'idea'),
                      ];
                      next.stageSync = markReverseSyncedFromPrototype(next, 'idea');
                    } else {
                      next.stageSync = prepareStageSyncBeforeIdeaMutation(next);
                      next.productGraph.genuiSurfaces = [
                        newCard,
                        ...next.productGraph.genuiSurfaces.filter((s) => (s.stage || 'idea') !== 'idea'),
                      ];
                    }
                  } else {
                    next.productGraph.genuiSurfaces.unshift(newCard);
                  }
                  actionsTaken.push(
                    stage === 'idea' ? ideaActionLabel : `推送决策确认卡：${surface.title}`
                  );
                  emit({ type: 'project_update', project: next });
                  const genuiCopy = [
                    effectiveTitle,
                    surface.description || '',
                    ...normalizedOptions.map((o) => `${o.label} ${o.description || ''}`),
                  ]
                    .filter(Boolean)
                    .join('\n');
                  const glossaryAudit = lintGlossaryForbiddenTerms({
                    content: genuiCopy,
                    tier1Resources: getActiveTier1Resources(),
                    locale: runLocale,
                  });
                  return {
                    ok: true,
                    ...(glossaryAudit.warnings.length > 0
                      ? {
                          warnings: glossaryAudit.warnings,
                          actionRequired:
                            'Detected forbidden brand glossary terms in Step 03 feature checklist (see warnings). Re-emit clean copy via emit_genui_decision.',
                        }
                      : {}),
                  };
                }
              );
            },
          }),
          propose_stage_action: tool({
            description:
              'Propose a 1-click Chat Handoff Card when the user asks to advance to another stage, sync upstream edits downstream, or edit an artifact belonging to a different stage. Never call with targetStage equal to the current stage.',
            parameters: z.object({
              targetStage: z.enum(['idea', 'sketch', 'prototype']),
              actionKind: z.enum(['advance', 'sync', 'edit']),
              buttonLabel: z
                .string()
                .describe(
                  runLocale === 'en'
                    ? 'Concise English CTA label e.g. "Switch to 2 Sketch & Draw Wireframe" or "Switch to 3 Prototype & Update Button"'
                    : 'Concise Chinese CTA label e.g. "切至 2 草图并绘制线框" or "切至 3 原型并更新按钮"'
                ),
              reason: z
                .string()
                .describe(
                  runLocale === 'en'
                    ? 'Brief 1-sentence English explanation of why this runs in targetStage'
                    : 'Brief 1-sentence Chinese explanation of why this runs in targetStage'
                ),
              followUpPrompt: z
                .string()
                .describe(
                  runLocale === 'en'
                    ? 'Complete concrete English instruction to execute once switched to targetStage'
                    : 'Complete concrete Chinese instruction to execute once switched to targetStage'
                ),
              displayPrompt: z
                .string()
                .optional()
                .describe(
                  runLocale === 'en'
                    ? 'Short clean English summary shown in the user chat bubble after clicking'
                    : 'Short clean Chinese summary shown in the user chat bubble after clicking'
                ),
              syncSource: z
                .enum(['initial', 'idea', 'sketch', 'idea-and-sketch'])
                .optional()
                .describe('Set when advancing/syncing downstream so sync state updates accurately'),
            }),
            execute: async ({
              targetStage,
              actionKind,
              buttonLabel,
              reason,
              followUpPrompt,
              displayPrompt,
              syncSource,
            }) => {
              if (targetStage === stage) {
                return {
                  ok: false,
                  error: `Already in "${stage}" stage. Execute directly using this stage's tools instead of proposing a stage switch.`,
                };
              }
              return runToolStep(
                'propose_stage_action',
                `生成跨阶段执行建议：${STAGE_META[targetStage].shortTitle}`,
                async () => {
                  stageProposal = {
                    id: `prop-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    targetStage,
                    actionKind,
                    buttonLabel: buttonLabel.trim().slice(0, 32),
                    reason: reason.trim().slice(0, 160),
                    followUpPrompt: followUpPrompt.trim(),
                    displayPrompt: displayPrompt?.trim() || buttonLabel.trim().slice(0, 32),
                    syncSource,
                    executed: false,
                  };
                  actionsTaken.push(`建议切至「${STAGE_META[targetStage].shortTitle}」：${stageProposal.buttonLabel}`);
                  return { ok: true, targetStage, buttonLabel: stageProposal.buttonLabel };
                },
                STAGE_META[targetStage].shortTitle
              );
            },
          }),
          run_design_review: tool({
            description:
              'Publish structured design, requirement, or wireframe flow critique findings into the workspace Design Review drawer across ALL 3 stages: Stage 1 Idea (requirement & P0/P1 scope completeness, persona/direction sharpness), Stage 2 Sketch (wireframe flow dead-ends, missing empty/loading/error states, CTA hierarchy), and Stage 3 Prototype (UX, WCAG accessibility, visual craft, and anti-AI-slop compliance). Replaces prior open findings of the current stage by default.',
            parameters: z.object({
              replaceOpen: z
                .boolean()
                .optional()
                .default(true)
                .describe('Replace prior unresolved findings of the current stage (keeps resolved history and other stages)'),
              items: z.array(
                z.object({
                  filePath: z
                    .string()
                    .optional()
                    .describe('Optional target HTML screen filename e.g. index.html or detail.html (Stage 3)'),
                  targetRef: z
                    .string()
                    .optional()
                    .describe('Optional target section/feature ID (Stage 1) or sketch element/frame ID (Stage 2)'),
                  personaName: z
                    .string()
                    .describe(
                      runLocale === 'en'
                        ? 'Reviewer persona name in English (e.g. "Maya Lin")'
                        : '审查角色姓名（如「林可」）'
                    ),
                  personaRole: z
                    .string()
                    .describe(
                      runLocale === 'en'
                        ? 'Concise English review focus / role (e.g. "Accessibility & Keyboard Audit")'
                        : '简洁中文审查视角或角色（如「无障碍与键盘操作审计」）'
                    ),
                  severity: z.enum(['insight', 'warning', 'opportunity']),
                  title: z
                    .string()
                    .describe(
                      runLocale === 'en'
                        ? 'Concise actionable finding title in English'
                        : '简明可执行的中文审查项标题'
                    ),
                  comment: z
                    .string()
                    .describe(
                      runLocale === 'en'
                        ? 'Concrete diagnosis in English'
                        : '具体问题诊断说明（中文）'
                    ),
                  fixPrompt: z
                    .string()
                    .describe(
                      runLocale === 'en'
                        ? 'Concrete English instruction to fix this finding'
                        : '可直接用于修复该问题的具体中文指令'
                    ),
                })
              ),
            }),
            execute: async ({ replaceOpen = true, items }) => {
              return runToolStep(
                'run_design_review',
                `执行设计审查（输出 ${items.length} 条可执行建议）`,
                async () => {
                  const stamped: CritiqueItemRecord[] = items.map((item, idx) => {
                    const normFp = item.filePath ? normalizeScreenFilePath(item.filePath) || item.filePath : undefined;
                    const cleanRef = item.targetRef?.trim() || undefined;
                    return {
                      id: `crit-${Date.now()}-${idx}`,
                      stage,
                      ...item,
                      ...(normFp ? { filePath: normFp } : {}),
                      ...(cleanRef ? { targetRef: cleanRef } : {}),
                      resolved: false,
                    };
                  });

                  // Deterministic Team Brand Glossary & Stage 3 Resource URI compliance backstop:
                  // ensures mounted brand glossary forbidden terms and broken res:// references are
                  // never missed during Design Review even if the LLM omitted them in `items`.
                  const existingReviewText = stamped
                    .map((c) => `${c.title} ${c.comment} ${c.fixPrompt}`.toLowerCase())
                    .join('\n');
                  const activeTier1ForReview = getActiveTier1Resources();
                  const isEnReview = runLocale === 'en';
                  const pushDeterministicCritique = (
                    extra: Omit<CritiqueItemRecord, 'id' | 'stage' | 'resolved'>
                  ) => {
                    stamped.push({
                      id: `crit-${Date.now()}-auto-${stamped.length}`,
                      stage,
                      ...extra,
                      resolved: false,
                    });
                  };

                  if (stage === 'idea') {
                    const ideaCopy = [
                      next.name,
                      next.productGraph.brief,
                      ...next.productGraph.tensionCards.map(
                        (t) => `${t.title} ${t.tagline} ${t.persona} ${t.differentiator}`
                      ),
                      ...next.productGraph.genuiSurfaces
                        .filter((s) => (s.stage || 'idea') === 'idea')
                        .flatMap((s) => [
                          s.title,
                          s.description || '',
                          ...s.options.map((o) => `${o.label} ${o.description || ''}`),
                        ]),
                    ]
                      .filter(Boolean)
                      .join('\n');
                    const gl = lintGlossaryForbiddenTerms({
                      content: ideaCopy,
                      tier1Resources: activeTier1ForReview,
                      locale: runLocale,
                    });
                    for (const hit of gl.hits) {
                      if (existingReviewText.includes(hit.forbidden.toLowerCase())) continue;
                      pushDeterministicCritique({
                        personaName: isEnReview ? 'Brand Compliance Gate' : '品牌术语合规走查',
                        personaRole: isEnReview ? 'Brand Glossary Audit' : '品牌词表红线核查',
                        severity: 'warning',
                        title: isEnReview
                          ? `Replace forbidden brand term "${hit.forbidden}"`
                          : `替换想法方案中的品牌禁用词「${hit.forbidden}」`,
                        comment: isEnReview
                          ? `Glossary "${hit.glossaryName}" (${hit.glossaryUri}) prohibits "${hit.forbidden}"${hit.reason ? ` (${hit.reason})` : ''}.`
                          : `团队术语表「${hit.glossaryName}」（${hit.glossaryUri}）明确禁止使用「${hit.forbidden}」${hit.reason ? `（${hit.reason}）` : ''}。`,
                        fixPrompt: isEnReview
                          ? `Replace every occurrence of "${hit.forbidden}" in the Stage 1 brief, product directions, and feature modules with "${hit.replacement || 'preferred brand terminology'}".`
                          : `请将「1 想法」简报、产品方向与功能模块中的所有「${hit.forbidden}」统一替换为规范词「${hit.replacement || '品牌推荐规范用语'}」。`,
                      });
                    }
                  } else if (stage === 'sketch') {
                    const sketchEls = extractLiveSketchElements(next.sketchSceneJson);
                    const sketchLabels = sketchEls
                      .map((el) => {
                        const lbl = typeof el.label === 'string' ? el.label : el.label?.text;
                        return `${lbl || ''} ${typeof el.text === 'string' ? el.text : ''}`.trim();
                      })
                      .filter(Boolean)
                      .join('\n');
                    const gl = lintGlossaryForbiddenTerms({
                      content: sketchLabels,
                      tier1Resources: activeTier1ForReview,
                      locale: runLocale,
                    });
                    for (const hit of gl.hits) {
                      if (existingReviewText.includes(hit.forbidden.toLowerCase())) continue;
                      pushDeterministicCritique({
                        personaName: isEnReview ? 'Brand Compliance Gate' : '品牌术语合规走查',
                        personaRole: isEnReview ? 'Brand Glossary Audit' : '品牌词表红线核查',
                        severity: 'warning',
                        title: isEnReview
                          ? `Replace forbidden wireframe label "${hit.forbidden}"`
                          : `替换线框草图中的品牌禁用词「${hit.forbidden}」`,
                        comment: isEnReview
                          ? `Wireframe copy contains "${hit.forbidden}", prohibited by "${hit.glossaryName}".`
                          : `草图节点文案中出现了团队词表「${hit.glossaryName}」禁止的用语「${hit.forbidden}」。`,
                        fixPrompt: isEnReview
                          ? `Use patch_sketch_elements to replace "${hit.forbidden}" with "${hit.replacement || 'preferred brand terminology'}".`
                          : `请使用 patch_sketch_elements 将线框草图中的「${hit.forbidden}」替换为规范词「${hit.replacement || '品牌推荐规范用语'}」。`,
                      });
                    }
                  } else {
                    for (const [fp, screenHtml] of Object.entries(next.files || {})) {
                      if (!screenHtml) continue;
                      const gl = lintGlossaryForbiddenTerms({
                        content: screenHtml,
                        tier1Resources: activeTier1ForReview,
                        isHtml: true,
                        locale: runLocale,
                      });
                      for (const hit of gl.hits) {
                        if (existingReviewText.includes(hit.forbidden.toLowerCase())) continue;
                        pushDeterministicCritique({
                          filePath: fp,
                          personaName: isEnReview ? 'Brand Compliance Gate' : '品牌术语合规走查',
                          personaRole: isEnReview ? 'Brand Glossary Audit' : '品牌词表红线核查',
                          severity: 'warning',
                          title: isEnReview
                            ? `Replace forbidden term "${hit.forbidden}" on ${fp}`
                            : `${fp} 包含品牌禁用词「${hit.forbidden}」`,
                          comment: isEnReview
                            ? `Screen ${fp} uses "${hit.forbidden}", prohibited by glossary "${hit.glossaryName}"${hit.reason ? ` (${hit.reason})` : ''}.`
                            : `页面 ${fp} 使用了术语表「${hit.glossaryName}」禁止的词汇「${hit.forbidden}」${hit.reason ? `（${hit.reason}）` : ''}。`,
                          fixPrompt: isEnReview
                            ? `Patch ${fp} via patch_html to replace "${hit.forbidden}" with "${hit.replacement || 'preferred brand terminology'}".`
                            : `请对 ${fp} 调用 patch_html，将「${hit.forbidden}」替换为规范词「${hit.replacement || '品牌推荐规范用语'}」。`,
                        });
                      }
                      const resIssues = validateResourceUrisInPrototypeHtml(
                        screenHtml,
                        workspaceResources
                      );
                      for (const issue of resIssues.slice(0, 3)) {
                        if (existingReviewText.includes(issue.uri.toLowerCase())) continue;
                        pushDeterministicCritique({
                          filePath: fp,
                          personaName: isEnReview ? 'Resource Integrity Audit' : '资源引用完整性走查',
                          personaRole: isEnReview ? 'Workspace Asset Check' : '空间资产路径核查',
                          severity: 'warning',
                          title: isEnReview
                            ? `Fix invalid resource URI "${issue.uri}" on ${fp}`
                            : `修复 ${fp} 中失效或误用的资源路径 ${issue.uri}`,
                          comment: issue.message,
                          fixPrompt: isEnReview
                            ? `Call search_resources to check valid workspace resource URIs and patch "${issue.uri}" in ${fp}${issue.suggestions.length > 0 ? ` (closest: ${issue.suggestions.join(', ')})` : ''}.`
                            : `请先调用 search_resources 核对有效的空间资源路径，并在 ${fp} 中修正「${issue.uri}」${issue.suggestions.length > 0 ? `（相近候选：${issue.suggestions.join('、')}）` : ''}。`,
                        });
                      }
                    }
                  }

                  const keptPrior = replaceOpen
                    ? next.critiques.filter(
                        (c) => c.resolved || (c.stage && c.stage !== stage)
                      )
                    : next.critiques;
                  next.critiques = [...stamped, ...keptPrior];
                  actionsTaken.push(`写入 ${stamped.length} 条结构化设计审查建议`);
                  emit({ type: 'project_update', project: next });
                  return {
                    ok: true,
                    count: stamped.length,
                    ids: stamped.map((c) => c.id),
                  };
                }
              );
            },
          }),
          resolve_critiques: tool({
            description:
              'Mark design review critique items of the current stage as resolved after fixing them (via update_product_graph / emit_genui_decision in Stage 1, patch_sketch_elements / generate_wireframe_sketch in Stage 2, or write_html / patch_html in Stage 3) so the top-right「审查」checklist and badge stay synchronized.',
            parameters: z.object({
              critiqueIds: z
                .array(z.string())
                .optional()
                .describe('Specific critique IDs from Active Unresolved Design Review Checklist'),
              resolveAll: z
                .boolean()
                .optional()
                .describe('Set true when all currently open critique items of the current stage have been addressed'),
              note: z.string().optional(),
            }),
            execute: async ({ critiqueIds, resolveAll, note }) => {
              return runToolStep(
                'resolve_critiques',
                resolveAll
                  ? '同步标记全部审查意见为已处理'
                  : `同步标记 ${critiqueIds?.length || 0} 条审查意见为已处理`,
                async () => {
                  const targetSet = new Set(critiqueIds || []);
                  let resolvedCount = 0;
                  next.critiques = next.critiques.map((c) => {
                    const belongsToCurrentStage = !c.stage || c.stage === stage;
                    if (
                      !c.resolved &&
                      (targetSet.has(c.id) || (Boolean(resolveAll) && belongsToCurrentStage))
                    ) {
                      resolvedCount += 1;
                      return { ...c, resolved: true };
                    }
                    return c;
                  });
                  const remainingOpen = next.critiques.filter((c) => !c.resolved).length;
                  if (resolvedCount > 0) {
                    actionsTaken.push(
                      `已将 ${resolvedCount} 条审查意见标为已处理${note ? `（${note}）` : ''}`
                    );
                    emit({ type: 'project_update', project: next });
                  }
                  return { ok: true, resolvedCount, remainingOpen };
                }
              );
            },
          }),
          resolve_comments: tool({
            description:
              'Mark open canvas pin comments or guest share comments as resolved_by_agent after fixing them via write_html or patch_html.',
            parameters: z.object({
              commentIds: z
                .array(z.string())
                .optional()
                .describe('Specific comment IDs from Active Open Canvas Pin / Guest Comments'),
              resolveAll: z
                .boolean()
                .optional()
                .describe('Set true when all currently open pin/guest comments have been addressed'),
            }),
            execute: async ({ commentIds, resolveAll }) => {
              return runToolStep(
                'resolve_comments',
                resolveAll
                  ? '同步标记全部画布批注为已处理'
                  : `同步标记 ${commentIds?.length || 0} 条画布批注为已处理`,
                async () => {
                  const targetSet = new Set(commentIds || []);
                  let resolvedCount = 0;
                  next.comments = next.comments.map((c) => {
                    if (c.status === 'open' && (resolveAll || targetSet.has(c.id))) {
                      resolvedCount += 1;
                      return { ...c, status: 'resolved_by_agent' as const };
                    }
                    return c;
                  });
                  const remainingOpen = next.comments.filter((c) => c.status === 'open').length;
                  if (resolvedCount > 0) {
                    actionsTaken.push(`已将 ${resolvedCount} 条画布批注标为已处理`);
                    emit({ type: 'project_update', project: next });
                  }
                  return { ok: true, resolvedCount, remainingOpen };
                }
              );
            },
          }),
          search_resources: tool({
            description:
              'Search the Workspace Design Resource Library and Brand Kits across all 9 categories (font, vector, icon-pack, image, spritesheet, component, motion, audio, video-loop, dataset, glossary, stencil, template, skill, checklist) by keyword, category, dual-polarity logo support, or officialLocked flag.',
            parameters: z.object({
              query: z
                .string()
                .optional()
                .describe('Optional search keyword matching resource name, res:// URI, font family, dataset columns, or glossary terms'),
              kind: z
                .enum(WORKSPACE_RESOURCE_KINDS as unknown as [string, ...string[]])
                .optional()
                .describe('Optional resource category filter'),
              officialLocked: z
                .boolean()
                .optional()
                .describe('Optional filter for official locked brand assets'),
              polarity: z
                .enum(['light', 'dark', 'dual'])
                .optional()
                .describe('Pass "dual" to filter vector logos with paired light/dark variants'),
              limit: z.number().int().min(1).max(40).optional(),
            }),
            execute: async (args) =>
              runToolStep(
                'search_resources',
                args.query
                  ? `检索设计资源「${args.query}」`
                  : args.kind
                    ? `检索「${args.kind}」类别设计资源`
                    : '检索空间设计资源目录',
                async () =>
                  executeSearchResourcesTool({
                    args,
                    project: next,
                    resources: workspaceResources,
                    brandKits: workspaceBrandKits,
                    locale: runLocale,
                  }),
                args.query || args.kind
              ),
          }),
          inspect_resource: tool({
            description:
              'Inspect full details of a Workspace Resource or Brand Kit on demand: list all icon URIs/SVGs inside an icon-pack, fetch exact expandable HTML/CSS/JS of a component, read first 20 rows & schema of a dataset, inspect Stage 2 stencil wireframe geometry, or read full skill/checklist/glossary Markdown.',
            parameters: z.object({
              uriOrId: z
                .string()
                .optional()
                .describe('Target resource URI (e.g. "res://icon-pack/shop", "res://component/top-nav", "res://dataset/products") or Brand Kit id/slug'),
              uri: z
                .string()
                .optional()
                .describe('Alias for uriOrId when passing a resource URI directly from search_resources results'),
              id: z
                .string()
                .optional()
                .describe('Alias for uriOrId when passing a resource or Brand Kit id'),
              iconFilter: z
                .string()
                .optional()
                .describe('Optional icon name substring filter when inspecting an icon-pack'),
              maxRows: z
                .number()
                .int()
                .min(1)
                .max(30)
                .optional()
                .describe('Max dataset rows to return (default 20)'),
            }),
            execute: async ({ uriOrId, uri, id, iconFilter, maxRows }) => {
              const resolvedTarget = (uriOrId || uri || id || '').trim();
              return runToolStep(
                'inspect_resource',
                `查看设计资源详情（${resolvedTarget || '未指定'}）`,
                () =>
                  executeInspectResourceTool({
                    uriOrId: resolvedTarget,
                    iconFilter,
                    maxRows,
                    project: next,
                    resources: workspaceResources,
                    brandKits: workspaceBrandKits,
                  }),
                resolvedTarget
              );
            },
          }),
          bind_project_resources: tool({
            description:
              'Mount or switch a Brand Kit (`brandKitId`) and/or bind/unbind specific `res://...` design resources (`addResourceUris`, `removeResourceUris`, `replaceResourceUris`) onto the active project across all stages.',
            parameters: z.object({
              brandKitId: z
                .string()
                .nullable()
                .optional()
                .describe('Brand Kit id, slug, or display name to mount onto this project (pass null to unmount)'),
              addResourceUris: z
                .array(z.string())
                .optional()
                .describe('List of res://... URIs to bind to this project'),
              removeResourceUris: z
                .array(z.string())
                .optional()
                .describe('List of res://... URIs to unbind from this project'),
              replaceResourceUris: z
                .array(z.string())
                .optional()
                .describe('Optional full replacement list of res://... URIs bound to this project'),
              applyBrandKitDesignSystem: z
                .boolean()
                .optional()
                .describe('When true (default), mounting a Brand Kit also switches the project designSystemSlug to the kit design system'),
            }),
            execute: async (args) =>
              runToolStep(
                'bind_project_resources',
                args.brandKitId
                  ? `挂载品牌套装（${args.brandKitId}）`
                  : '更新项目挂载资源',
                async () => {
                  const prevDsSlug = next.productGraph.designSystemSlug;
                  const res = executeBindProjectResourcesTool({
                    args,
                    project: next,
                    resources: workspaceResources,
                    brandKits: workspaceBrandKits,
                    stage,
                    resolveActiveDesignSystem: resolveCurrentActiveDesignSystemItem,
                    onSwitchDesignSystemSlug: (nextDsSlug) => {
                      if (next.productGraph.designSystemSlug !== nextDsSlug) {
                        next.stageSync = prepareStageSyncBeforeDesignSystemMutation(
                          next,
                          nextDsSlug
                        );
                        next.productGraph.designSystemSlug = nextDsSlug;
                        next.productGraph.designSystemLocked = true;
                        next.productGraph.tweaks = {
                          densityScale: next.productGraph.tweaks.densityScale,
                          fontMood: 'design-system',
                          darkMode: false,
                          themePolarity: 'auto',
                        };
                      }
                    },
                  });
                  if (res.ok) {
                    let appliedDesignSystemTokensCss: string | undefined;
                    if (prevDsSlug !== next.productGraph.designSystemSlug) {
                      const switchedBundle = await loadDesignSystemBundle(
                        next.productGraph.designSystemSlug,
                        next.workspaceId
                      ).catch(() => null);
                      if (switchedBundle?.tokensCss) {
                        appliedDesignSystemTokensCss = distillTokensCssForPrompt(
                          switchedBundle.tokensCss,
                          2400
                        );
                      }
                    }
                    actionsTaken.push(
                      res.brandKitName
                        ? `挂载品牌套装「${res.brandKitName}」`
                        : `更新项目挂载资源（${res.boundResourceUris.length} 项）`
                    );
                    emit({ type: 'project_update', project: next });
                    return appliedDesignSystemTokensCss
                      ? { ...res, appliedDesignSystemTokensCss }
                      : res;
                  }
                  return res;
                },
                args.brandKitId || undefined
              ),
          }),
          save_workspace_resource: tool({
            description:
              'Author, precipitate, or update a reusable resource in the Workspace Design Resource Library (`glossary`, `checklist`, `skill`, `dataset` JSON/CSV, `vector` SVG logo with optional paired `darkVariantSvg`, `icon-pack`, `component` auto-tokenized to CSS variables, `motion` Canvas/Lottie, `template`, or `stencil`), bind it to the active project by default, and return its canonical `res://...` URI for immediate same-turn consumption.',
            parameters: SAVE_WORKSPACE_RESOURCE_PARAMETERS,
            execute: async (args) => {
              const displayName =
                (args.name || '').trim().slice(0, 36) ||
                (runLocale === 'en' ? 'Design Resource' : '设计资源');
              return runToolStep(
                'save_workspace_resource',
                `保存设计资源「${displayName}」（${args.kind}）`,
                async () => {
                  const res = await executeSaveWorkspaceResourceTool({
                    args,
                    project: next,
                    resources: workspaceResources,
                    brandKits: workspaceBrandKits,
                    stage,
                    activeFilePath,
                    selectedSketchElementIds: request.selectedSketchElementIds,
                    brandAssets: workspaceBrandAssets,
                    actor: effectiveActor,
                    locale: runLocale,
                    resolveActiveDesignSystem: resolveCurrentActiveDesignSystemItem,
                    resolveTokensCss: async (targetDsSlug) => {
                      const slugToLoad =
                        (targetDsSlug || '').trim() || next.productGraph.designSystemSlug;
                      const loaded = await loadDesignSystemBundle(
                        slugToLoad,
                        next.workspaceId
                      ).catch(() => null);
                      if (loaded?.tokensCss) {
                        return loaded.tokensCss;
                      }
                      if (slugToLoad === dsBundle.slug && dsBundle.tokensCss) {
                        return dsBundle.tokensCss;
                      }
                      return undefined;
                    },
                    onResourceSaved: (saved, isUpdate) => {
                      resourcesMutatedThisRun = true;
                      if (!isUpdate) {
                        createdResourceCountThisRun += 1;
                      }
                      workspaceResources = [
                        saved,
                        ...workspaceResources.filter((r) => r.id !== saved.id),
                      ];
                      emit({
                        type: 'resources_update',
                        action: isUpdate ? 'resource_updated' : 'resource_created',
                        resource: saved,
                      });
                    },
                  });
                  if (res.ok) {
                    actionsTaken.push(
                      res.boundToProject
                        ? res.action === 'updated'
                          ? `更新并挂载设计资源「${res.resource.name}」（${res.uri}）`
                          : `入库并挂载设计资源「${res.resource.name}」（${res.uri}）`
                        : res.action === 'updated'
                          ? `已更新设计资源「${res.resource.name}」（${res.uri}）`
                          : `已入库设计资源「${res.resource.name}」（${res.uri}）`
                    );
                    if (res.boundToProject) {
                      emit({ type: 'project_update', project: next });
                    }
                  }
                  return res;
                },
                args.slugHint || args.kind,
                (res) =>
                  res.ok
                    ? res.action === 'updated'
                      ? `已更新设计资源「${res.resource.name}」（${res.uri}）`
                      : `已入库设计资源「${res.resource.name}」（${res.uri}）`
                    : undefined
              );
            },
          }),
          save_brand_kit: tool({
            description:
              'Assemble, save, or update a Workspace Brand Kit combining a Design System (`designSystemSlug`) and workspace resources (`resourceUris`), optionally marking it as workspace default (`isDefault`) and mounting it onto the active project (`bindToProject`, default true).',
            parameters: SAVE_BRAND_KIT_PARAMETERS,
            execute: async (args) => {
              const displayName =
                (args.name || '').trim().slice(0, 36) ||
                (runLocale === 'en' ? 'Brand Kit' : '品牌套装');
              return runToolStep(
                'save_brand_kit',
                `保存品牌套装「${displayName}」`,
                async () => {
                  const prevDsSlug = next.productGraph.designSystemSlug;
                  const activeCatalog = latestCatalogForResponse || assetCatalog;
                  const res = await executeSaveBrandKitTool({
                    args,
                    project: next,
                    resources: workspaceResources,
                    brandKits: workspaceBrandKits,
                    stage,
                    actor: effectiveActor,
                    locale: runLocale,
                    availableDesignSystems: activeCatalog?.designSystems,
                    resolveActiveDesignSystem: resolveCurrentActiveDesignSystemItem,
                    onSwitchDesignSystemSlug: (nextDsSlug) => {
                      if (next.productGraph.designSystemSlug !== nextDsSlug) {
                        next.stageSync = prepareStageSyncBeforeDesignSystemMutation(
                          next,
                          nextDsSlug
                        );
                        next.productGraph.designSystemSlug = nextDsSlug;
                        next.productGraph.designSystemLocked = true;
                        next.productGraph.tweaks = {
                          densityScale: next.productGraph.tweaks.densityScale,
                          fontMood: 'design-system',
                          darkMode: false,
                          themePolarity: 'auto',
                        };
                      }
                    },
                    onBrandKitSaved: (savedKit, isUpdate, promotedResources) => {
                      resourcesMutatedThisRun = true;
                      createdBrandKitIdThisRun = savedKit.id;
                      if (promotedResources.length > 0) {
                        const promotedById = new Map(
                          promotedResources.map((r) => [r.id, r])
                        );
                        workspaceResources = workspaceResources.map(
                          (r) => promotedById.get(r.id) || r
                        );
                        for (const pr of promotedResources) {
                          if (!workspaceResources.some((r) => r.id === pr.id)) {
                            workspaceResources.unshift(pr);
                          }
                          emit({
                            type: 'resources_update',
                            action: 'resource_updated',
                            resource: pr,
                          });
                        }
                      }
                      workspaceBrandKits = [
                        savedKit,
                        ...workspaceBrandKits
                          .filter((k) => k.id !== savedKit.id)
                          .map((k) => (savedKit.isDefault ? { ...k, isDefault: false } : k)),
                      ];
                      emit({
                        type: 'resources_update',
                        action: isUpdate ? 'brand_kit_updated' : 'brand_kit_created',
                        brandKit: savedKit,
                      });
                    },
                  });
                  if (res.ok) {
                    let appliedDesignSystemTokensCss: string | undefined;
                    if (prevDsSlug !== next.productGraph.designSystemSlug) {
                      const switchedBundle = await loadDesignSystemBundle(
                        next.productGraph.designSystemSlug,
                        next.workspaceId
                      ).catch(() => null);
                      if (switchedBundle?.tokensCss) {
                        appliedDesignSystemTokensCss = distillTokensCssForPrompt(
                          switchedBundle.tokensCss,
                          2400
                        );
                      }
                    }
                    actionsTaken.push(
                      res.boundToProject
                        ? res.action === 'updated'
                          ? `更新并挂载品牌套装「${res.brandKit.name}」`
                          : `创建并挂载品牌套装「${res.brandKit.name}」`
                        : res.action === 'updated'
                          ? `已更新品牌套装「${res.brandKit.name}」`
                          : `已保存品牌套装「${res.brandKit.name}」`
                    );
                    if (res.boundToProject) {
                      emit({ type: 'project_update', project: next });
                    }
                    return appliedDesignSystemTokensCss
                      ? { ...res, appliedDesignSystemTokensCss }
                      : res;
                  }
                  return res;
                },
                args.designSystemSlug || undefined,
                (res) =>
                  res.ok
                    ? res.action === 'updated'
                      ? `已更新品牌套装「${res.brandKit.name}」`
                      : `已保存品牌套装「${res.brandKit.name}」`
                    : undefined
              );
            },
          }),
      };

      // Strictly scope available tools to the user's current stage so the Agent NEVER jumps ahead uninvited
      const allowed = new Set(getAllowedToolsForStage(stage, { includeResourceTools: true }));
      const scoped: Record<string, (typeof allTools)[keyof typeof allTools]> = {};
      for (const [k, v] of Object.entries(allTools)) {
        if (allowed.has(k)) {
          const origExecute = v.execute;
          scoped[k] = origExecute
            ? ({
                ...v,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                execute: async (args: any, execOptions?: any) => {
                  const tcId =
                    typeof execOptions?.toolCallId === 'string' && execOptions.toolCallId
                      ? execOptions.toolCallId
                      : undefined;
                  if (tcId) {
                    seenOrExecutedToolCallIds.add(tcId);
                  }
                  const execPromise = activeToolCallIdStorage.run(tcId, async () => {
                    let toolRes: unknown;
                    let threwErr: unknown;
                    let didThrow = false;
                    try {
                      toolRes = await (origExecute as (a: any, o?: any) => Promise<unknown>)(
                        args,
                        execOptions
                      );
                      return toolRes;
                    } catch (err) {
                      didThrow = true;
                      threwErr = err;
                      throw err;
                    } finally {
                      if (tcId && pendingStreamingToolSteps.has(tcId)) {
                        const resObj =
                          toolRes && typeof toolRes === 'object'
                            ? (toolRes as { ok?: unknown; error?: unknown })
                            : undefined;
                        const earlyFailed = didThrow || resObj?.ok === false;
                        const errDetail = didThrow
                          ? threwErr instanceof Error
                            ? threwErr.message
                            : String(threwErr)
                          : typeof resObj?.error === 'string'
                            ? resObj.error
                            : undefined;
                        finalizeUnclaimedStreamingToolStep(tcId, {
                          isError: earlyFailed,
                          detail: errDetail,
                        });
                      }
                    }
                  });
                  inFlightToolPromises.add(execPromise);
                  void execPromise.then(
                    () => inFlightToolPromises.delete(execPromise),
                    () => inFlightToolPromises.delete(execPromise)
                  );
                  return execPromise;
                },
              } as (typeof allTools)[keyof typeof allTools])
            : v;
        }
      }
      return scoped;
    };

    const buildStageToolDefinitions = (): AgentToolDefinition[] => {
      const scoped = buildTools();
      return Object.entries(scoped).map(([name, t]) => ({
        name,
        description: t.description || name,
        parameters: t.parameters as z.ZodTypeAny,
        readOnly:
          name === 'read_html' ||
          name === 'search_resources' ||
          name === 'inspect_resource',
        destructive: name === 'delete_html',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        execute: (args: any) => (t.execute as (a: any, ctx?: any) => Promise<unknown>)(args, {}),
      }));
    };

    let effectiveModelUsed =
      resolvedModel.kind === 'local-cli' &&
      resolvedModel.modelId.toLowerCase() === LOCAL_CLI_DEFAULT_MODEL
        ? formatModelDisplayLabel(resolvedModel.provider, resolvedModel.modelId, runLocale)
        : resolvedModel.modelId;
    let promptTokensAcc = 0;
    let completionTokensAcc = 0;
    let totalTokensAcc = 0;

    const executeStreamAttempt = async (
      parts: Array<{ type: 'text'; text: string } | { type: 'image'; image: string }>
    ): Promise<string> => {
      let textAcc = '';
      let hadToolBoundary = false;
      const prefixFilter = createStreamPrefixSanitizer();
      const emitFilteredText = (rawDelta: string) => {
        if (!rawDelta) return;
        if (hadToolBoundary && rawDelta.trim().length > 0) {
          hadToolBoundary = false;
          if (!textAcc.endsWith('\n\n') && !rawDelta.startsWith('\n')) {
            const sep = textAcc.endsWith('\n') ? '\n' : '\n\n';
            textAcc += sep;
            emit({ type: 'text_delta', delta: sep });
          }
        }
        textAcc += rawDelta;
        emit({ type: 'text_delta', delta: rawDelta });
      };
      const markToolBoundary = () => {
        const pending = prefixFilter.flush();
        if (pending) emitFilteredText(pending);
        prefixFilter.reset();
        if (textAcc.trim().length > 0) {
          hadToolBoundary = true;
        }
      };

      const writeHtmlPreviewControllers = new Map<
        string,
        ReturnType<typeof createThrottledWriteHtmlPreviewController>
      >();
      const startWriteHtmlPreview = (toolCallId: string, toolName: string) => {
        if (stage !== 'prototype' || toolName !== 'write_html' || !toolCallId) return;
        if (writeHtmlPreviewControllers.has(toolCallId)) return;
        writeHtmlPreviewControllers.set(
          toolCallId,
          createThrottledWriteHtmlPreviewController({
            toolCallId,
            defaultFilePath: activeFilePath || 'index.html',
            onEmit: (frame) => {
              if (signal?.aborted) return;
              emit({
                type: 'html_preview_delta',
                toolCallId: frame.toolCallId,
                filePath: frame.filePath,
                html: rehydrateBrandAssetUrisInHtml(frame.html, workspaceBrandAssets),
                ...(frame.done ? { done: true } : {}),
              });
            },
          })
        );
      };
      const pushWriteHtmlPreviewDelta = (
        toolCallId: string,
        toolName: string | undefined,
        jsonDelta: string
      ) => {
        if (stage !== 'prototype' || !toolCallId || !jsonDelta) return;
        if (!writeHtmlPreviewControllers.has(toolCallId) && toolName === 'write_html') {
          startWriteHtmlPreview(toolCallId, toolName);
        }
        writeHtmlPreviewControllers.get(toolCallId)?.pushDelta(jsonDelta);
      };
      const finishAllWriteHtmlPreviews = () => {
        for (const ctrl of writeHtmlPreviewControllers.values()) {
          ctrl.finish();
        }
        writeHtmlPreviewControllers.clear();
      };

      if (resolvedModel.kind === 'local-cli') {
        const stageToolDefs = buildStageToolDefinitions();
        const mcpServer = await startLocalMcpServer(stageToolDefs, {
          signal,
          onToolBoundary: markToolBoundary,
          onActivity: pingActivity,
        });
        try {
          const textPrompt = parts
            .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
            .map((p) => p.text)
            .join('\n\n');
          const cliImages = parts
            .filter((p): p is { type: 'image'; image: string } => p.type === 'image')
            .map((p) => ({ dataUrl: p.image }));

          const cliResult = await runLocalCliAgentStream({
            provider: resolvedModel.provider,
            model: resolvedModel.explicitModel,
            systemPrompt,
            historyMessages,
            userText: textPrompt,
            images: cliImages.length > 0 ? cliImages : undefined,
            mcpServer,
            allowedToolNames: stageToolDefs.map((d) => d.name),
            signal,
            onTextDelta: (delta) => {
              if (signal?.aborted) return;
              const filtered = prefixFilter.push(delta);
              if (filtered) emitFilteredText(filtered);
            },
            onThinkingDelta: (delta) => {
              if (signal?.aborted || !delta) return;
              thinkingAcc += delta;
              emit({ type: 'thinking_delta', delta });
            },
            onToolBoundary: markToolBoundary,
            onToolInputStart: ({ toolCallId, toolName }) => {
              startWriteHtmlPreview(toolCallId, toolName);
            },
            onToolInputJsonDelta: ({ toolCallId, toolName, partialJson }) => {
              pushWriteHtmlPreviewDelta(toolCallId, toolName, partialJson);
            },
            onActivity: pingActivity,
          });
          if (
            cliResult.modelUsed &&
            cliResult.modelUsed.toLowerCase() !== LOCAL_CLI_DEFAULT_MODEL &&
            resolvedModel.modelId.toLowerCase() === LOCAL_CLI_DEFAULT_MODEL
          ) {
            effectiveModelUsed = cliResult.modelUsed;
          }
          if (cliResult.tokenUsage && cliResult.tokenUsage.totalTokens > 0) {
            promptTokensAcc += cliResult.tokenUsage.promptTokens;
            completionTokensAcc += cliResult.tokenUsage.completionTokens;
            totalTokensAcc += cliResult.tokenUsage.totalTokens;
            onStepTokenUsage?.(Math.round(cliResult.tokenUsage.totalTokens));
          }
        } finally {
          finishAllWriteHtmlPreviews();
          await mcpServer.close();
        }
        const tail = prefixFilter.flush();
        if (tail) emitFilteredText(tail);
        return textAcc;
      }

      const effectiveProtoArch = resolveEffectivePrototypeArchitecture(
        next.productGraph,
        sketchIsStaleForPrototype ? 0 : sketchScreenCount
      );
      const isMultiScreenProtoRun =
        stage === 'prototype' &&
        (effectiveProtoArch === 'multi-page' ||
          Object.keys(next.files).length >= 2 ||
          Boolean(request.contextRefs?.some((r) => r.kind === 'file' && r.value === '*')) ||
          /多页|拆分为多页|multi-page/i.test(request.prompt) ||
          shouldSyncSinglePageArchitecture(request.prompt) ||
          shouldSyncMultiPageArchitecture(request.prompt));

      const effectiveModel = wrapLanguageModelWithMaxTokensFallback(resolvedModel.model, {
        provider: resolvedModel.provider,
        modelId: resolvedModel.modelId,
      });
      const recommendedMaxTokens = resolveRecommendedMaxOutputTokens(
        resolvedModel.provider,
        resolvedModel.modelId
      );
      const useExplicitCacheControl = shouldUseExplicitPromptCacheControl(
        resolvedModel.provider,
        resolvedModel.modelId,
        resolvedModel.baseUrl
      );
      const segmentedSystemMessages: CoreMessage[] = useExplicitCacheControl
        ? [
            {
              role: 'system',
              content: staticSystemPrompt,
              providerOptions: {
                anthropic: { cacheControl: { type: 'ephemeral' } },
                openrouter: { cacheControl: { type: 'ephemeral' } },
              },
            },
            ...(dynamicSystemPrompt
              ? [{ role: 'system' as const, content: dynamicSystemPrompt }]
              : []),
          ]
        : [];

      const result = streamText({
        model: effectiveModel,
        ...(useExplicitCacheControl ? {} : { system: systemPrompt }),
        messages: [
          ...segmentedSystemMessages,
          ...historyMessages,
          { role: 'user', content: parts },
        ],
        maxTokens: recommendedMaxTokens,
        maxSteps: isMultiScreenProtoRun ? 18 : 10,
        toolCallStreaming: true,
        abortSignal: signal,
        tools: buildTools(),
      });

      let stepUsageCaptured = false;
      let streamThrew = false;
      const unclaimedTruncatedTools: string[] = [];
      try {
        for await (const part of result.fullStream) {
          if (signal?.aborted) break;
          if (part.type !== 'error') {
            pingActivity();
          }
          if (part.type === 'tool-call-streaming-start') {
            markToolBoundary();
            announceStreamingToolStart(part.toolCallId, part.toolName);
            startWriteHtmlPreview(part.toolCallId, part.toolName);
          } else if (part.type === 'tool-call-delta') {
            // Feed watchdog AND parse incremental write_html HTML/CSS deltas for live preview
            pushWriteHtmlPreviewDelta(
              part.toolCallId,
              part.toolName,
              typeof part.argsTextDelta === 'string' ? part.argsTextDelta : ''
            );
          } else if (part.type === 'tool-call' || part.type === 'tool-result') {
            if ('toolCallId' in part && typeof part.toolCallId === 'string') {
              writeHtmlPreviewControllers.get(part.toolCallId)?.finish();
              writeHtmlPreviewControllers.delete(part.toolCallId);
            }
            markToolBoundary();
          } else if (part.type === 'text-delta') {
            const filtered = prefixFilter.push(part.textDelta);
            if (filtered) emitFilteredText(filtered);
          } else if (part.type === 'reasoning') {
            thinkingAcc += part.textDelta;
            emit({ type: 'thinking_delta', delta: part.textDelta });
          } else if (part.type === 'step-finish') {
            for (const [remainingTcId, pendingEntry] of Array.from(
              pendingStreamingToolSteps.entries()
            )) {
              if (!signal?.aborted) {
                unclaimedTruncatedTools.push(pendingEntry.step.name);
              }
              finalizeUnclaimedStreamingToolStep(remainingTcId, {
                isError: true,
                detail:
                  !signal?.aborted
                    ? '工具参数输出未完整结束（可能触及模型输出长度上限）'
                    : undefined,
                suppressBroadcast: Boolean(signal?.aborted),
              });
            }
            seenOrExecutedToolCallIds.clear();
            if (part.usage) {
              const pt = Number(part.usage.promptTokens);
              const ct = Number(part.usage.completionTokens);
              const tt = Number(part.usage.totalTokens);
              let stepDelta = 0;
              if (Number.isFinite(pt) && pt > 0) promptTokensAcc += pt;
              if (Number.isFinite(ct) && ct > 0) completionTokensAcc += ct;
              if (Number.isFinite(tt) && tt > 0) {
                stepDelta = Math.round(tt);
                totalTokensAcc += tt;
                stepUsageCaptured = true;
              } else if (
                (Number.isFinite(pt) && pt > 0) ||
                (Number.isFinite(ct) && ct > 0)
              ) {
                stepDelta = Math.round(
                  (Number.isFinite(pt) && pt > 0 ? pt : 0) +
                    (Number.isFinite(ct) && ct > 0 ? ct : 0)
                );
                totalTokensAcc += stepDelta;
                stepUsageCaptured = true;
              }
              if (stepDelta > 0) {
                onStepTokenUsage?.(stepDelta);
              }
            }
          } else if (part.type === 'error') {
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
          }
        }
      } catch (streamErr) {
        streamThrew = true;
        throw streamErr;
      } finally {
        finishAllWriteHtmlPreviews();
        // Settle any sibling tool execution already in progress (e.g. parallel tool 0 running async I/O
        // while tool 1 threw InvalidToolArgumentsError in parseToolCall) so terminal statuses never race.
        if (!signal?.aborted && inFlightToolPromises.size > 0) {
          await Promise.allSettled(Array.from(inFlightToolPromises));
        }
        for (const [remainingTcId, pendingEntry] of Array.from(pendingStreamingToolSteps.entries())) {
          if (!streamThrew && !signal?.aborted) {
            unclaimedTruncatedTools.push(pendingEntry.step.name);
          }
          finalizeUnclaimedStreamingToolStep(remainingTcId, {
            isError: true,
            detail:
              !streamThrew && !signal?.aborted
                ? '工具参数输出未完整结束（可能触及模型输出长度上限）'
                : undefined,
            suppressBroadcast: Boolean(signal?.aborted),
          });
        }
        seenOrExecutedToolCallIds.clear();
      }
      if (!signal?.aborted && unclaimedTruncatedTools.length > 0) {
        const tailBeforeCheck = prefixFilter.flush();
        if (tailBeforeCheck) emitFilteredText(tailBeforeCheck);
        const hasValidFallbackHtml =
          stage === 'prototype' &&
          Boolean(textAcc.trim()) &&
          (() => {
            const candidate = extractHtmlBlock(textAcc);
            return Boolean(
              candidate &&
                !auditPrototypeHtml(
                  rehydrateBrandAssetUrisInHtml(candidate, workspaceBrandAssets),
                  next.files
                ).syntaxError
            );
          })();
        if (actionsTaken.length === 0 && !hasValidFallbackHtml) {
          throw new Error('模型输出的工具参数未完整结束（可能触及输出长度上限或 JSON 被截断）');
        }
        actionsTaken.push(
          runLocale === 'en'
            ? `Partial tool call truncated by output limit (${unclaimedTruncatedTools.join(', ')})`
            : `部分工具调用因输出截断未完成（${unclaimedTruncatedTools.join(', ')}）`
        );
      }
      if (!stepUsageCaptured && !signal?.aborted) {
        try {
          const finalUsage = await result.usage;
          if (finalUsage) {
            const pt = Number(finalUsage.promptTokens);
            const ct = Number(finalUsage.completionTokens);
            const tt = Number(finalUsage.totalTokens);
            if (Number.isFinite(pt) && pt > 0) promptTokensAcc += pt;
            if (Number.isFinite(ct) && ct > 0) completionTokensAcc += ct;
            if (Number.isFinite(tt) && tt > 0) {
              totalTokensAcc += tt;
            } else if ((Number.isFinite(pt) && pt > 0) || (Number.isFinite(ct) && ct > 0)) {
              totalTokensAcc += (Number.isFinite(pt) && pt > 0 ? pt : 0) + (Number.isFinite(ct) && ct > 0 ? ct : 0);
            }
          }
        } catch {
          // Ignore providers / mocks that omit usage metadata
        }
      }
      const tail = prefixFilter.flush();
      if (tail) emitFilteredText(tail);
      return textAcc;
    };

    try {
      const hasAttachedImages = userParts.some((p) => p.type === 'image');
      let fullText = '';
      const runWithVisionFallback = async (): Promise<string> => {
        try {
          return await executeStreamAttempt(userParts);
        } catch (firstErr) {
          if (
            !signal?.aborted &&
            hasAttachedImages &&
            actionsTaken.length === 0 &&
            isImageUnsupportedError(firstErr)
          ) {
            visionDegradeNotice =
              runLocale === 'en'
                ? `Note: Upstream model "${resolvedModel.modelId}" rejected image input; automatically retried with text and DOM context.`
                : `提示：上游模型「${resolvedModel.modelId}」拒绝了图片输入，已自动降级为纯文本与 DOM 结构上下文重试。`;
            const warnChunk = `${visionDegradeNotice}\n`;
            thinkingAcc += warnChunk;
            emit({ type: 'thinking_delta', delta: warnChunk });
            return await executeStreamAttempt(
              userParts.filter((p): p is { type: 'text'; text: string } => p.type === 'text')
            );
          }
          throw firstErr;
        }
      };

      while (true) {
        try {
          fullText = await runWithVisionFallback();
          break;
        } catch (attemptErr) {
          if (
            !signal?.aborted &&
            actionsTaken.length === 0 &&
            resolvedFailoverQueue.length > 0 &&
            isRetryableFailoverModelError(attemptErr)
          ) {
            const failedLabel = formatModelDisplayLabel(
              resolvedModel.provider,
              resolvedModel.modelId,
              runLocale
            );
            const nextCandidate = resolvedFailoverQueue.shift()!;
            resolvedModel = nextCandidate;
            effectiveModelUsed =
              resolvedModel.kind === 'local-cli' &&
              resolvedModel.modelId.toLowerCase() === LOCAL_CLI_DEFAULT_MODEL
                ? formatModelDisplayLabel(resolvedModel.provider, resolvedModel.modelId, runLocale)
                : resolvedModel.modelId;
            const nextLabel = formatModelDisplayLabel(
              resolvedModel.provider,
              resolvedModel.modelId,
              runLocale
            );
            const failoverNotice =
              runLocale === 'en'
                ? `Note: Model "${failedLabel}" hit a rate limit or upstream 5xx error; automatically failing over to backup model "${nextLabel}".\n`
                : `提示：模型「${failedLabel}」触发限流或上游繁忙，已自动切换至备用模型「${nextLabel}」继续执行。\n`;
            thinkingAcc += failoverNotice;
            emit({ type: 'thinking_delta', delta: failoverNotice });
            continue;
          }
          throw attemptErr;
        }
      }

      if (stage === 'prototype' && actionsTaken.length === 0) {
        const rawHtml = extractHtmlBlock(fullText);
        if (rawHtml) {
          const audit = auditPrototypeHtml(
            rehydrateBrandAssetUrisInHtml(rawHtml, workspaceBrandAssets),
            next.files,
            {
              allowExternalAssets: Boolean(
                next.productGraph.prototypeConfig?.allowExternalAssets
              ),
              workspaceResources,
              tier1Resources: getActiveTier1Resources(),
              locale: runLocale,
            }
          );
          if (!audit.syntaxError) {
            const prevVerLen = next.versions.length;
            const parentBeforeBackup = resolveParentVersionId(next, 'prototype_html', activeFilePath);
            const branchName = resolveActiveBranchName(next, 'prototype_html', activeFilePath, 'main');
            next.versions = ensureSnapshotBeforeOverwrite(
              next,
              {
                kind: 'prototype_html',
                filePath: activeFilePath,
              },
              undefined,
              actor,
              runLocale
            );
            if (next.versions.length > prevVerLen) {
              const backupSnap = next.versions[next.versions.length - 1];
              if (backupSnap && !backupSnap.resourceLock) {
                const backupLock = buildSnapshotResourceLock(
                  backupSnap.content,
                  workspaceResources,
                  next.resourceLock
                );
                if (backupLock) backupSnap.resourceLock = backupLock;
              }
            }
            if (!isBlankProject && !request.syncSource) {
              next.stageSync = prepareStageSyncBeforePrototypeMutation(next);
            }
            next.files[activeFilePath] = audit.sanitizedHtml;
            const fallbackSnapshotLock = buildSnapshotResourceLock(
              audit.sanitizedHtml,
              workspaceResources,
              next.resourceLock
            );
            if (fallbackSnapshotLock) {
              next.resourceLock = {
                ...(next.resourceLock || {}),
                ...fallbackSnapshotLock,
              };
            }
            pruneStaleProjectResourceLocks(
                    next,
                    workspaceResources,
                    workspaceBrandKits,
                    resolveCurrentActiveDesignSystemItem()?.linkedResources
                  );
            next.activeScreenFilePath = activeFilePath;
            writtenScreensThisRun.add(activeFilePath);
            registerOrUpdateScreen(next, activeFilePath, next.name);
            if (isBlankProject || Boolean(request.syncSource)) {
              next.stageSync = markPrototypeSynced(next, undefined, {
                preserveDesignSystemOverride: shouldPreserveDsOverrideOnPartialSync(),
              });
            }
            const newFallbackVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
            next.versions.push({
              id: newFallbackVerId,
              projectId: next.id,
              parentVersionId:
                next.versions.length > prevVerLen
                  ? next.versions[next.versions.length - 1]?.id ?? parentBeforeBackup
                  : parentBeforeBackup,
              branchName,
              stage: 'prototype',
              kind: 'prototype_html',
              filePath: activeFilePath,
              label:
                runLocale === 'en'
                  ? `Update: ${request.prompt.slice(0, 24)}`
                  : `更新：${request.prompt.slice(0, 14)}`,
              content: audit.sanitizedHtml,
              ...(fallbackSnapshotLock ? { resourceLock: fallbackSnapshotLock } : {}),
              createdAt: new Date().toISOString(),
              ...versionActorFields,
            });
            next.activeVersionByKey = {
              ...(next.activeVersionByKey || {}),
              [getArtifactVersionKey('prototype_html', activeFilePath)]: newFallbackVerId,
            };
            actionsTaken.push(`更新 ${activeFilePath}`);
            emit({ type: 'project_update', project: next });
          }
        }
      }

      // Conservative cross-module fallback across all 3 stages: if stage artifacts were mutated in
      // response to an explicit "adopt/fix ALL critiques" prompt and the model omitted resolve_critiques,
      // synchronize the current stage's open critique checklist cleanly.
      {
        const mutatedStageArtifactThisRun =
          stage === 'prototype'
            ? toolSteps.some(
                (s) => (s.name === 'write_html' || s.name === 'patch_html') && s.status === 'done'
              ) || actionsTaken.some((a) => a.startsWith('更新 '))
            : stage === 'sketch'
              ? toolSteps.some(
                  (s) =>
                    (s.name === 'generate_wireframe_sketch' ||
                      s.name === 'patch_sketch_elements') &&
                    s.status === 'done'
                )
              : toolSteps.some(
                  (s) =>
                    (s.name === 'update_product_graph' || s.name === 'emit_genui_decision') &&
                    s.status === 'done'
                );
        const calledResolveCritiquesAnyStage = toolSteps.some(
          (s) => s.name === 'resolve_critiques' && s.status === 'done'
        );
        const calledRunReviewAnyStage = toolSteps.some(
          (s) => s.name === 'run_design_review' && s.status === 'done'
        );
        if (
          mutatedStageArtifactThisRun &&
          !calledResolveCritiquesAnyStage &&
          !calledRunReviewAnyStage &&
          openCritiques.length > 0 &&
          shouldAutoResolveOpenCritiques(request.prompt)
        ) {
          const openIdsAtStart = new Set(openCritiques.map((c) => c.id));
          let autoCount = 0;
          next.critiques = next.critiques.map((c) => {
            if (!c.resolved && openIdsAtStart.has(c.id)) {
              autoCount += 1;
              return { ...c, resolved: true };
            }
            return c;
          });
          if (autoCount > 0) {
            actionsTaken.push(`已同步将 ${autoCount} 条设计审查意见标为已处理`);
            emit({ type: 'project_update', project: next });
          }
        }
      }

      if (stage === 'prototype') {
        const mutatedHtmlThisRun =
          toolSteps.some((s) => (s.name === 'write_html' || s.name === 'patch_html') && s.status === 'done') ||
          actionsTaken.some((a) => a.startsWith('更新 '));
        const calledResolveComments = toolSteps.some(
          (s) => s.name === 'resolve_comments' && s.status === 'done'
        );
        const calledSetArchitecture = toolSteps.some(
          (s) => s.name === 'set_prototype_architecture' && s.status === 'done'
        );

        if (
          mutatedHtmlThisRun &&
          !calledResolveComments &&
          openComments.length > 0 &&
          shouldAutoResolveOpenComments(request.prompt)
        ) {
          const openIdsAtStart = new Set(openComments.map((c) => c.id));
          let autoCount = 0;
          next.comments = next.comments.map((c) => {
            if (c.status === 'open' && openIdsAtStart.has(c.id)) {
              autoCount += 1;
              return { ...c, status: 'resolved_by_agent' as const };
            }
            return c;
          });
          if (autoCount > 0) {
            actionsTaken.push(`已同步将 ${autoCount} 条画布批注标为已处理`);
            emit({ type: 'project_update', project: next });
          }
        }

        // Link coordinated multi-page snapshots created/updated together in a single Agent turn
        const survivingGroupEntries = Array.from(finalVersionIdByScreen.entries()).filter(
          ([fp]) => fp in next.files
        );
        let groupStamped = false;
        if (survivingGroupEntries.length >= 2) {
          const groupId = `grp-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
          const groupLabel = deriveTurnVersionGroupLabel(
            request.displayContent,
            request.prompt,
            survivingGroupEntries.length,
            runLocale
          );
          const groupedVerIds = new Set(survivingGroupEntries.map(([, vid]) => vid));
          next.versions = next.versions.map((v) =>
            groupedVerIds.has(v.id) ? { ...v, groupId, groupLabel } : v
          );
          groupStamped = true;
        }

        // Conservative architecture sync fallback: if the resulting screen topology matches an
        // explicit single-page or multi-page switch/split/merge prompt (or split out of single-spa)
        // and the model omitted `set_prototype_architecture`, keep `prototypeConfig` synchronized.
        let archSynced = false;
        const finalFileCount = Object.keys(next.files).length;
        if (!calledSetArchitecture && finalFileCount > 0) {
          const currentArch = normalizePrototypeArchitecture(
            next.productGraph.prototypeConfig?.architecture
          );
          const existingAllowExt = next.productGraph.prototypeConfig?.allowExternalAssets;
          if (
            finalFileCount === 1 &&
            shouldSyncSinglePageArchitecture(request.prompt) &&
            currentArch !== 'single-spa'
          ) {
            next.productGraph.prototypeConfig = {
              architecture: 'single-spa',
              entryFilePath: resolveEntryScreenFilePath(next),
              ...(typeof existingAllowExt === 'boolean'
                ? { allowExternalAssets: existingAllowExt }
                : {}),
            };
            actionsTaken.push('已同步页面架构策略为「单文件 SPA」');
            archSynced = true;
          } else if (
            finalFileCount >= 2 &&
            ((initialFileCount <= 1 && currentArch === 'single-spa') ||
              (shouldSyncMultiPageArchitecture(request.prompt) && currentArch !== 'multi-page'))
          ) {
            next.productGraph.prototypeConfig = {
              architecture: 'multi-page',
              entryFilePath: resolveEntryScreenFilePath(next),
              ...(typeof existingAllowExt === 'boolean'
                ? { allowExternalAssets: existingAllowExt }
                : {}),
            };
            actionsTaken.push('已同步页面架构策略为「多页面流程」');
            archSynced = true;
          }
        }

        // Land focus on entry screen after batch multi-screen creation (blank canvas OR SPA split)
        let focusShifted = false;
        if (writtenScreensThisRun.size >= 2) {
          const entryFp = resolveEntryScreenFilePath(next);
          if (entryFp && writtenScreensThisRun.has(entryFp) && next.activeScreenFilePath !== entryFp) {
            next.activeScreenFilePath = entryFp;
            focusShifted = true;
          }
        }
        if (groupStamped || focusShifted || archSynced) {
          emit({ type: 'project_update', project: next });
        }

        // End-of-run project-wide broken-link summary across all screens (after write, patch, delete, or rename)
        const mutatedPrototypeFilesThisRun =
          mutatedHtmlThisRun ||
          toolSteps.some(
            (s) => (s.name === 'delete_html' || s.name === 'rename_screen') && s.status === 'done'
          );
        if (mutatedPrototypeFilesThisRun && Object.keys(next.files).length > 0) {
          const linkAudit = scanPrototypeScreenLinks(next.files);
          if (linkAudit.brokenLinks.length > 0) {
            const summary = linkAudit.brokenLinks
              .slice(0, 6)
              .map((b) => `${b.fromFilePath} → ${b.targetFilePath}`)
              .join('、');
            actionsTaken.push(
              `检测到 ${linkAudit.brokenLinks.length} 处未创建的跨页跳转（${summary}）`
            );
          }
        }
      }

      const cleanedText = sanitizeAssistantReply(fullText);
      const currentDsSlug = (next.productGraph.designSystemSlug || '').trim();
      const activeDsLabel =
        createdDesignSystems.find((d) => d.slug === currentDsSlug)?.name ||
        latestCatalogForResponse?.designSystems.find((d) => d.slug === currentDsSlug)?.name ||
        assetCatalog?.designSystems.find((d) => d.slug === currentDsSlug)?.name ||
        (currentDsSlug === dsBundle.slug ? activeDsDisplayName : '') ||
        (/^custom-/i.test(currentDsSlug)
          ? runLocale === 'en'
            ? 'Custom System'
            : '自定义规范'
          : currentDsSlug) ||
        (runLocale === 'en' ? 'Default System' : '默认规范');
      const localizedActionsTaken =
        runLocale === 'en' ? actionsTaken.map(localizeStepText) : actionsTaken;
      const replyBase =
        cleanedText ||
        (localizedActionsTaken.length > 0
          ? runLocale === 'en'
            ? `Completed: ${localizedActionsTaken.join('; ')}.`
            : `已完成：${localizedActionsTaken.join('；')}。`
          : runLocale === 'en'
            ? `Updated and applied the "${activeDsLabel}" design system.`
            : `已完成更新并应用「${activeDsLabel}」设计规范。`);
      const reply = visionDegradeNotice ? `${visionDegradeNotice}\n\n${replyBase}` : replyBase;

      const badgeLabel =
        resolvedModel.kind === 'local-cli'
          ? `HiDesign (${getAiProviderShortTag(resolvedModel.provider, runLocale)})`
          : `HiDesign (${resolvedModel.provider})`;
      next.messages.push(
        {
          id: `usr-${Date.now()}`,
          role: 'user',
          stage,
          content: request.prompt,
          ...(request.displayContent ? { displayContent: request.displayContent } : {}),
          attachments: request.referenceImages?.map((i) => ({ name: i.name, dataUrl: i.dataUrl })),
          contextRefs: request.contextRefs,
          quotedContext: request.quotedContext,
          createdAt: new Date().toISOString(),
        },
        {
          id: `ast-${Date.now() + 1}`,
          role: 'assistant',
          stage: switchStage || stage,
          agentBadge: badgeLabel,
          content: reply,
          thinking: thinkingAcc || undefined,
          toolSteps,
          actionsTaken: localizedActionsTaken,
          ...(stageProposal ? { stageProposal } : {}),
          modelUsed: effectiveModelUsed,
          createdAt: new Date().toISOString(),
        }
      );

      const response: AgentRunResponse = {
        project: next,
        reply,
        thinking: thinkingAcc || undefined,
        toolSteps,
        agentBadge: badgeLabel,
        actionsTaken: localizedActionsTaken,
        ...(stageProposal ? { stageProposal } : {}),
        ...(latestCatalogForResponse ? { catalog: latestCatalogForResponse } : {}),
        ...(createdDesignSystems.length > 0 ? { createdDesignSystems } : {}),
        ...(resourcesMutatedThisRun
          ? {
              resourcesMutated: true,
              createdResourceCount: createdResourceCountThisRun,
              ...(createdBrandKitIdThisRun
                ? { createdBrandKitId: createdBrandKitIdThisRun }
                : {}),
            }
          : {}),
        modelUsed: effectiveModelUsed,
        mode: 'live-llm',
        switchStage,
        ...(totalTokensAcc > 0
          ? {
              tokenUsage: {
                ...(promptTokensAcc > 0 ? { promptTokens: promptTokensAcc } : {}),
                ...(completionTokensAcc > 0 ? { completionTokens: completionTokensAcc } : {}),
                totalTokens: totalTokensAcc,
              },
            }
          : {}),
      };
      emit({ type: 'done', response });
      return response;
    } catch (err) {
      if (signal?.aborted) throw err;
      const diag = formatModelErrorForUser(err, resolvedModel.provider, resolvedModel.modelId);
      const rawMsg = `${diag.error}｜${diag.hint}`;
      throw new Error(runLocale === 'en' ? translateUiText(rawMsg, 'en') : rawMsg);
    }
}

/**
 * Derives a concise, designer-friendly summary/group label from the user's `displayContent` or `prompt`
 * (stripping noisy parenthetical element counts like `(175 元素)` and multi-sentence system suffixes).
 */
export function deriveTurnVersionGroupLabel(
  displayContent?: string | null,
  prompt?: string | null,
  pageCount = 2,
  locale: UiLocale = 'zh'
): string {
  const rawSource = (displayContent || prompt || '').trim();
  const singleLine = rawSource
    .split(/\r?\n/)[0]
    .replace(/\s*[（(]\d+\s*(?:个?元素|elements?)[)）]\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const firstClause = !displayContent?.trim()
    ? singleLine.split(/[。！？]/)[0]?.trim() || singleLine
    : singleLine;
  if (!firstClause) {
    if (locale === 'en') {
      return pageCount > 1 ? `Multi-screen batch (${pageCount} screens)` : 'Updated screen';
    }
    return pageCount > 1 ? `多页联动（${pageCount} 页）` : '更新页面';
  }
  const maxLen = locale === 'en' ? 42 : 28;
  return firstClause.length > maxLen ? `${firstClause.slice(0, maxLen - 1)}…` : firstClause;
}
