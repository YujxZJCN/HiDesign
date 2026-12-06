import { computeLegacySketchContentRev, computeSketchContentRev } from './sketchSemantic';
import type { StageSyncState } from './stageWorkflow';

const ISO_OR_SLASH_DATE_RE = /\b20[12]\d[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])\b/g;
const ZH_FULL_DATE_RE = /20[12]\d\s*年\s*(?:0?[1-9]|1[0-2])\s*月(?:\s*(?:0?[1-9]|[12]\d|3[01])\s*[日号])?/g;
const BARE_YEAR_RE = /^20[12]\d\s*年?$/;
const RESOLUTION_TOKEN_RE = /\b\d{3,4}\s*[×x*]\s*\d{3,4}\b|\b\d{3,4}\s*px\b/gi;
const VERSION_TOKEN_RE = /\b(?:v\d+(?:\.\d+)+|v0\b|rev\.?\s*[a-z0-9]+)\b/gi;

// Unmistakably synthetic wireframe/whiteboard stamp tokens (EN + ZH)
const STRONG_WIREFRAME_META_RE =
  /\b(?:LO[- ]?FI|LOW[- ]?FI|MID[- ]?FI|HI[- ]?FI|LOW\s+FIDELITY|WIREFRAME|FIDELITY|GREYBOX|GRAYBOX|REDLINE|REV\.?\s*[A-Z0-9]+|v\d+(?:\.\d+)+)\b|\b(?:DESKTOP|MOBILE|IPHONE|IPAD|TABLET)\s+\d{3,4}(?:\s*[×x*]\s*\d{3,4})?\b|(?:桌面端|移动端|手机端|网页端)\s*\d{3,4}(?:\s*[×x*]\s*\d{3,4})?|\b\d{3,4}\s*[×x*]\s*\d{3,4}\b/i;

// Tokens that are metadata when combined with other metadata tokens or dates/versions/resolutions
const AUX_META_TOKEN_RE =
  /\b(?:DATE|DEVICE|FIDELITY|LOW|MED|MEDIUM|HIGH|REV|VERSION|DRAFT|SPEC|SKETCH|MOCKUP|PROTOTYPE|WIRE|DESKTOP|MOBILE|IPHONE|IPAD|TABLET|WEB|APP|PC|H5|IOS|ANDROID|VIEWPORT|CANVAS)\b|(?:更新于|创建于|日期|设备|分辨率|保真度\s*[:：]?\s*[低中高]|保真度|低保真线框|低保真草图|低保真|中保真|高保真|线框草图|线框图|线框|草图|桌面端|移动端|手机端|网页端|版本)/gi;

const STRONG_ZH_META_RE = /(?:低保真线框|低保真草图|线框草图|线框图|低保真|保真度\s*[:：]?\s*[低中高]?)/;

function stripAllMetadataTokens(text: string): string {
  return text
    .replace(ISO_OR_SLASH_DATE_RE, '')
    .replace(ZH_FULL_DATE_RE, '')
    .replace(RESOLUTION_TOKEN_RE, '')
    .replace(VERSION_TOKEN_RE, '')
    .replace(new RegExp(STRONG_WIREFRAME_META_RE.source, 'gi'), '')
    .replace(AUX_META_TOKEN_RE, '')
    .replace(/\b20[12]\d\b/g, '')
    .replace(/[\s·•/|,:;：—–_\-()（）[\]【】]+/g, '')
    .trim();
}

function hasAnyDate(text: string): boolean {
  ISO_OR_SLASH_DATE_RE.lastIndex = 0;
  ZH_FULL_DATE_RE.lastIndex = 0;
  const hit = ISO_OR_SLASH_DATE_RE.test(text) || ZH_FULL_DATE_RE.test(text);
  ISO_OR_SLASH_DATE_RE.lastIndex = 0;
  ZH_FULL_DATE_RE.lastIndex = 0;
  return hit;
}

function hasResolutionOrVersion(text: string): boolean {
  RESOLUTION_TOKEN_RE.lastIndex = 0;
  VERSION_TOKEN_RE.lastIndex = 0;
  const hit = RESOLUTION_TOKEN_RE.test(text) || VERSION_TOKEN_RE.test(text);
  RESOLUTION_TOKEN_RE.lastIndex = 0;
  VERSION_TOKEN_RE.lastIndex = 0;
  return hit;
}

function isPureMetadataSegment(segment: string, lineHasStrongMetaOrDate: boolean): boolean {
  const s = segment.trim();
  if (!s) return true;

  // Bare 4-digit year segment (e.g. "2025" or "2026")
  if (BARE_YEAR_RE.test(s)) return true;

  const hasDate = hasAnyDate(s);
  const hasStrongEn = STRONG_WIREFRAME_META_RE.test(s);
  const hasStrongZh = STRONG_ZH_META_RE.test(s);
  const hasResOrVer = hasResolutionOrVersion(s);

  const remainder = stripAllMetadataTokens(s);
  if (remainder.length > 0) return false;

  // Always drop if this segment carries an explicit date, resolution, version, or strong wireframe keyword
  if (hasDate || hasStrongEn || hasStrongZh || hasResOrVer) {
    return true;
  }

  // Drop auxiliary device/label segments (e.g. "DESKTOP", "MOBILE", "桌面端", "低保真")
  // when the surrounding line contains a date, version, resolution, or strong wireframe stamp,
  // OR when the segment combines 2+ auxiliary tokens (e.g. "DEVICE DESKTOP", "桌面端 低保真").
  if (lineHasStrongMetaOrDate) {
    return true;
  }

  const auxMatches = s.match(AUX_META_TOKEN_RE) || [];
  if (auxMatches.length >= 2) {
    return true;
  }

  // Pure uppercase English device/stamp badge like "DESKTOP" or "MOBILE" alone in a multi-segment header
  if (/^(?:DESKTOP|MOBILE|IPHONE|IPAD|LO-?FI|LOW|WIREFRAME|REDLINE|GREYBOX)$/i.test(s)) {
    return true;
  }

  return false;
}

function sanitizeSingleSketchLine(rawLine: string): string {
  const trimmed = rawLine.trim();
  if (!trimmed) return '';

  // Remove trailing parenthetical pure metadata stamp, e.g. "排产台（2026-04-09）" or "排产台 (WIREFRAME v0.1)"
  let working = trimmed
    .replace(/\s*[（(]\s*([^（）()]+?)\s*[）)]\s*$/g, (full, inner: string) =>
      isPureMetadataSegment(inner, true) ? '' : full
    )
    .trim();
  if (!working) return '';

  const lineHasDate = hasAnyDate(working);
  const lineHasStrongMeta =
    STRONG_WIREFRAME_META_RE.test(working) ||
    STRONG_ZH_META_RE.test(working) ||
    hasResolutionOrVersion(working);

  // Fast path: entire line is purely synthetic whiteboard metadata (e.g. "2026-04-09 · DESKTOP · LO-FI",
  // "DATE 2023-05-12 · DEVICE DESKTOP 1440 · FIDELITY LOW", "2026年11月25日 · 桌面端 1440 · 低保真")
  if (
    (lineHasDate || lineHasStrongMeta) &&
    stripAllMetadataTokens(working).length === 0
  ) {
    return '';
  }

  // Split by header metadata delimiters without breaking fractions like "3/4" or times like "02:41:07 / 03:12:40"
  const delimiterRe = /(\s*[·•|]\s*|\s+\/\s+|\s+[—–]\s+)/;
  if (delimiterRe.test(working)) {
    const tokens = working.split(delimiterRe);
    const segments: string[] = [];
    const seps: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      if (i % 2 === 0) segments.push(tokens[i]);
      else seps.push(tokens[i]);
    }

    const lineContextMeta = lineHasDate || lineHasStrongMeta || segments.some((seg) => isPureMetadataSegment(seg, false));
    if (lineContextMeta) {
      const keptIndices: number[] = [];
      for (let i = 0; i < segments.length; i += 1) {
        if (!isPureMetadataSegment(segments[i], lineContextMeta)) {
          keptIndices.push(i);
        }
      }
      if (keptIndices.length === 0) {
        return '';
      }
      if (keptIndices.length < segments.length) {
        let rebuilt = segments[keptIndices[0]].trim();
        for (let k = 1; k < keptIndices.length; k += 1) {
          const prevIdx = keptIndices[k - 1];
          const sep = seps[prevIdx] || ' · ';
          rebuilt += `${sep}${segments[keptIndices[k]].trim()}`;
        }
        working = rebuilt.trim();
      }
    }
  }

  // Also check slash-delimited metadata stamps without spaces like "2024-06-11/390×844/LO-FI"
  if ((lineHasDate || lineHasStrongMeta) && working.includes('/')) {
    const slashParts = working.split('/').map((p) => p.trim());
    if (slashParts.length >= 2 && slashParts.every((p) => isPureMetadataSegment(p, true))) {
      return '';
    }
  }

  // Re-check trailing parenthetical after stripping trailing segments
  working = working
    .replace(/\s*[（(]\s*([^（）()]+?)\s*[）)]\s*$/g, (full, inner: string) =>
      isPureMetadataSegment(inner, true) ? '' : full
    )
    .trim();

  return working;
}

/**
 * Strips synthetic whiteboard metadata stamps (dates, versions, viewport/device dimensions,
 * fidelity tags like "2026-04-09 · DESKTOP · LO-FI", "WIREFRAME v0.1", "2026-11-25 · 桌面端 · 低保真",
 * trailing "· 2025"/"· 2026") from sketch labels while preserving genuine product UI copy.
 */
export function sanitizeSketchLabel(raw: string, _now?: Date): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';

  const lines = trimmed.split(/\r?\n/);
  if (lines.length === 1) {
    return sanitizeSingleSketchLine(lines[0]);
  }

  const cleanedLines = lines
    .map((line) => sanitizeSingleSketchLine(line))
    .filter((line) => line.length > 0);
  return cleanedLines.join('\n').trim();
}

interface LooseSketchElement extends Record<string, unknown> {
  id?: string;
  type?: string;
  text?: string;
  originalText?: string;
  label?: string | { text?: string };
  containerId?: string | null;
  boundElements?: Array<{ id?: string; type?: string }> | null;
  width?: number;
  height?: number;
  isDeleted?: boolean;
}

function isSmallDecorativeStampBox(el: LooseSketchElement): boolean {
  const type = String(el.type || '').toLowerCase();
  if (type !== 'rectangle' && type !== 'ellipse' && type !== 'diamond') return false;
  const w = Math.abs(Number(el.width) || 0);
  const h = Math.abs(Number(el.height) || 0);
  return w > 0 && w <= 520 && h > 0 && h <= 72;
}

/**
 * Cleans synthetic date/wireframe metadata elements from both raw AI sketch skeletons
 * and already-hydrated Excalidraw scenes (including bound text + small stamp pill boxes).
 */
export function sanitizeExcalidrawElements(
  rawElements: readonly unknown[],
  now?: Date
): { elements: unknown[]; changed: boolean } {
  if (!Array.isArray(rawElements) || rawElements.length === 0) {
    return { elements: Array.isArray(rawElements) ? [...rawElements] : [], changed: false };
  }

  const elements = rawElements as LooseSketchElement[];
  const droppedTextIds = new Set<string>();
  const droppedContainerIds = new Set<string>();
  const updatedTextById = new Map<string, string>();
  let changed = false;

  // Map containerId -> all live bound element IDs
  const byId = new Map<string, LooseSketchElement>();
  for (const el of elements) {
    if (el && typeof el === 'object' && typeof el.id === 'string') {
      byId.set(el.id, el);
    }
  }

  // Pass 1: inspect text elements (standalone + bound)
  for (const el of elements) {
    if (!el || typeof el !== 'object' || el.isDeleted) continue;
    const type = String(el.type || '').toLowerCase();
    if (type !== 'text') continue;

    const sourceText =
      typeof el.originalText === 'string' && el.originalText.trim()
        ? el.originalText
        : typeof el.text === 'string'
          ? el.text
          : '';
    if (!sourceText.trim()) continue;

    const cleaned = sanitizeSketchLabel(sourceText, now);
    if (cleaned !== sourceText.trim()) {
      changed = true;
      if (!cleaned) {
        if (typeof el.id === 'string') {
          droppedTextIds.add(el.id);
        }
        // If bound to a small decorative pill/stamp box with no other live bound elements, drop the container too
        if (typeof el.containerId === 'string' && el.containerId) {
          const container = byId.get(el.containerId);
          if (container && isSmallDecorativeStampBox(container)) {
            const otherBounds = (Array.isArray(container.boundElements) ? container.boundElements : []).filter(
              (b) => b && b.id && b.id !== el.id
            );
            if (otherBounds.length === 0 && typeof container.id === 'string') {
              droppedContainerIds.add(container.id);
            }
          }
        }
      } else if (typeof el.id === 'string') {
        updatedTextById.set(el.id, cleaned);
      }
    }
  }

  // Pass 2: rebuild array cleanly (also handles raw skeleton elements without IDs)
  const nextElements: unknown[] = [];
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    const id = typeof el.id === 'string' ? el.id : undefined;

    if (id && (droppedTextIds.has(id) || droppedContainerIds.has(id))) {
      continue;
    }

    const type = String(el.type || '').toLowerCase();
    if (!el.isDeleted && type === 'text' && !id) {
      const sourceText = typeof el.text === 'string' ? el.text : '';
      const cleaned = sanitizeSketchLabel(sourceText, now);
      if (cleaned !== sourceText.trim()) {
        changed = true;
        if (!cleaned) continue;
        nextElements.push({ ...el, text: cleaned });
        continue;
      }
    }

    if (id && updatedTextById.has(id)) {
      const cleaned = updatedTextById.get(id)!;
      nextElements.push({
        ...el,
        text: cleaned,
        ...(typeof el.originalText === 'string' ? { originalText: cleaned } : {}),
      });
      continue;
    }

    // Handle raw skeleton shape labels (`label: string` or `label: { text: string }`)
    if (!el.isDeleted && el.label !== undefined) {
      const rawLbl =
        typeof el.label === 'string'
          ? el.label
          : el.label && typeof el.label === 'object' && typeof el.label.text === 'string'
            ? el.label.text
            : '';
      if (rawLbl.trim()) {
        const cleanedLbl = sanitizeSketchLabel(rawLbl, now);
        if (cleanedLbl !== rawLbl.trim()) {
          changed = true;
          if (!cleanedLbl && isSmallDecorativeStampBox(el)) {
            continue;
          }
          const copy: LooseSketchElement = { ...el };
          if (!cleanedLbl) {
            delete copy.label;
          } else if (typeof el.label === 'string') {
            copy.label = cleanedLbl;
          } else {
            copy.label = { ...el.label, text: cleanedLbl };
          }
          nextElements.push(copy);
          continue;
        }
      }
    }

    // Clean stale boundElements references on kept containers
    if (Array.isArray(el.boundElements) && droppedTextIds.size > 0) {
      const filteredBounds = el.boundElements.filter((b) => !b?.id || !droppedTextIds.has(b.id));
      if (filteredBounds.length !== el.boundElements.length) {
        changed = true;
        nextElements.push({ ...el, boundElements: filteredBounds });
        continue;
      }
    }

    nextElements.push(el);
  }

  return { elements: nextElements, changed };
}

const SKETCH_SANITIZE_CACHE_MAX = 48;
const sketchSanitizeCache = new Map<string, { json: string; changed: boolean }>();

export const STRIPPED_PERSISTED_SKETCH_APP_STATE_KEYS: ReadonlySet<string> = new Set<string>([
  'activeEmbeddable',
  'activeTool',
  'collaborators',
  'contextMenu',
  'croppingElementId',
  'currentHoveredFontFamily',
  'cursorButton',
  'defaultSidebarDockedPreference',
  'draggingElement',
  'editingElement',
  'editingFrame',
  'editingGroupId',
  'editingLinearElement',
  'editingTextElement',
  'elementsToHighlight',
  'errorMessage',
  'fileHandle',
  'followedBy',
  'frameToHighlight',
  'height',
  'hoveredElementIds',
  'isCropping',
  'isLoading',
  'isResizing',
  'isRotating',
  'lastPointerDownWith',
  'multiElement',
  'newElement',
  'offsetLeft',
  'offsetTop',
  'openDialog',
  'openMenu',
  'openPopup',
  'openSidebar',
  'originSnapOffset',
  'pasteDialog',
  'penDetected',
  'pendingImageElementId',
  'previousSelectedElementIds',
  'resizingElement',
  'scrolledOutside',
  'selectedElementIds',
  'selectedElementsAreBeingDragged',
  'selectedGroupIds',
  'selectedLinearElement',
  'selectionElement',
  'shouldCacheIgnoreZoom',
  'showHyperlinkPopup',
  'snapLines',
  'startBoundElement',
  'stats',
  'suggestedBindings',
  'toast',
  'userToFollow',
  'width',
]);

export function sanitizePersistedSketchAppState(
  rawAppState: Record<string, unknown> | null | undefined
): { appState: Record<string, unknown> | null; changed: boolean } {
  if (!rawAppState || typeof rawAppState !== 'object' || Array.isArray(rawAppState)) {
    return { appState: rawAppState ?? null, changed: false };
  }
  let changed = false;
  for (const key of Object.keys(rawAppState)) {
    if (STRIPPED_PERSISTED_SKETCH_APP_STATE_KEYS.has(key)) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    return { appState: rawAppState, changed: false };
  }
  const cleaned: Record<string, unknown> = {};
  for (const key of Object.keys(rawAppState)) {
    if (STRIPPED_PERSISTED_SKETCH_APP_STATE_KEYS.has(key)) continue;
    cleaned[key] = rawAppState[key];
  }
  return { appState: cleaned, changed: true };
}

export function sanitizeExcalidrawSceneJson(
  sketchSceneJson: string | null | undefined,
  now?: Date
): { json: string; changed: boolean } {
  if (!sketchSceneJson) {
    return { json: sketchSceneJson || '', changed: false };
  }
  const useCache = now === undefined;
  if (useCache) {
    const hit = sketchSanitizeCache.get(sketchSceneJson);
    if (hit) {
      sketchSanitizeCache.delete(sketchSceneJson);
      sketchSanitizeCache.set(sketchSceneJson, hit);
      return { json: hit.json, changed: hit.changed };
    }
  }
  let out: { json: string; changed: boolean };
  try {
    const parsed = JSON.parse(sketchSceneJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.elements)) {
      out = { json: sketchSceneJson, changed: false };
    } else {
      const result = sanitizeExcalidrawElements(parsed.elements, now);
      const appStateResult =
        parsed.appState && typeof parsed.appState === 'object' && !Array.isArray(parsed.appState)
          ? sanitizePersistedSketchAppState(parsed.appState as Record<string, unknown>)
          : { appState: null, changed: false };
      if (!result.changed && !appStateResult.changed) {
        out = { json: sketchSceneJson, changed: false };
      } else {
        out = {
          json: JSON.stringify({
            ...parsed,
            elements: result.elements,
            ...(appStateResult.changed ? { appState: appStateResult.appState } : {}),
          }),
          changed: true,
        };
      }
    }
  } catch {
    out = { json: sketchSceneJson, changed: false };
  }
  if (useCache) {
    if (sketchSanitizeCache.size >= SKETCH_SANITIZE_CACHE_MAX) {
      const oldest = sketchSanitizeCache.keys().next().value;
      if (oldest !== undefined) sketchSanitizeCache.delete(oldest);
    }
    sketchSanitizeCache.set(sketchSceneJson, out);
  }
  return { json: out.json, changed: out.changed };
}

/**
 * Pre-populates `sketchSanitizeCache` directly from an already-in-memory Excalidraw scene right
 * after `serializeExcalidrawSketchScene`, avoiding a redundant `JSON.parse(serialized)` inside
 * `prepareStageSyncBeforeSketchMutation` / `sanitizeExcalidrawSceneJson` whenever the in-memory
 * elements & sanitized `appState` already satisfy all persistence invariants.
 */
export function primeSanitizedSketchSceneFromMemory(
  serializedJson: string | null | undefined,
  elements: readonly unknown[],
  appState: Record<string, unknown> | null | undefined
): void {
  if (!serializedJson || !Array.isArray(elements)) return;
  const elResult = sanitizeExcalidrawElements(elements);
  const appResult =
    appState && typeof appState === 'object' && !Array.isArray(appState)
      ? sanitizePersistedSketchAppState(appState)
      : { appState: null, changed: false };
  if (elResult.changed || appResult.changed) return;
  if (sketchSanitizeCache.has(serializedJson)) {
    sketchSanitizeCache.delete(serializedJson);
  } else if (sketchSanitizeCache.size >= SKETCH_SANITIZE_CACHE_MAX) {
    const oldest = sketchSanitizeCache.keys().next().value;
    if (oldest !== undefined) sketchSanitizeCache.delete(oldest);
  }
  sketchSanitizeCache.set(serializedJson, { json: serializedJson, changed: false });
}

/**
 * Strips legacy synthetic wireframe metadata stamps from a persisted project's sketchSceneJson
 * while keeping `stageSync.prototypeSyncedSketchRev` aligned so cleanup never creates a false
 * Sketch -> Prototype drift banner.
 */
export function sanitizeProjectSketchMetadata<
  T extends { sketchSceneJson: string; stageSync?: StageSyncState },
>(project: T, now?: Date): T {
  const { json: cleanedSketchJson, changed } = sanitizeExcalidrawSceneJson(project.sketchSceneJson, now);
  if (!changed) return project;

  let nextStageSync = project.stageSync;
  if (nextStageSync?.prototypeSyncedSketchRev) {
    const oldRev = computeSketchContentRev(project.sketchSceneJson);
    const oldLegacyRev = computeLegacySketchContentRev(project.sketchSceneJson);
    if (
      nextStageSync.prototypeSyncedSketchRev === oldRev ||
      (oldLegacyRev && nextStageSync.prototypeSyncedSketchRev === oldLegacyRev)
    ) {
      nextStageSync = {
        ...nextStageSync,
        prototypeSyncedSketchRev: computeSketchContentRev(cleanedSketchJson),
      };
    }
  }

  return {
    ...project,
    sketchSceneJson: cleanedSketchJson,
    ...(nextStageSync ? { stageSync: nextStageSync } : {}),
  };
}
