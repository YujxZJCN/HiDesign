import {
  normalizePrototypeArchitecture,
  type ArtifactVersionRecord,
  type GenUIDecisionOption,
  type GenUIDecisionSurface,
  type ProductGraph,
  type ProjectCommentRecord,
  type ProjectRecord,
  type ScreenSpec,
  type StageMode,
  type TensionCard,
  type WorkspaceRole,
} from './index';
import { sanitizePersistedSketchAppState } from './sketchSanitizer';

// ============================================================================
// Collaboration Types (Presence, Cursors, WebSocket / SSE Protocol, CRDT Ops)
// ============================================================================

export interface CollaboratorColor {
  background: string;
  stroke: string;
}

export interface CollabSketchCursor {
  kind: 'sketch';
  x: number;
  y: number;
  tool: 'pointer' | 'laser';
  button: 'up' | 'down';
}

export interface CollabPrototypeCursor {
  kind: 'prototype';
  screenFilePath: string;
  /** Normalized 0..100 coordinates inside the prototype preview frame */
  xPct: number;
  yPct: number;
}

export type CollabCursorState = CollabSketchCursor | CollabPrototypeCursor;

export interface CollabPresencePeer {
  clientId: string;
  userId: string;
  userName: string;
  avatarUrl?: string;
  role: WorkspaceRole;
  isWorkspaceOwner?: boolean;
  color: CollaboratorColor;
  stage: StageMode;
  screenFilePath?: string;
  cursor?: CollabCursorState | null;
  selectedElementIds?: Record<string, true>;
  updatedAt: number;
}

export interface SketchCrdtElement {
  id: string;
  type?: string;
  version?: number;
  versionNonce?: number;
  updated?: number;
  isDeleted?: boolean;
  index?: string | null;
  __slim?: boolean;
  [key: string]: unknown;
}

export interface SketchCrdtDeltaPayload {
  elements: SketchCrdtElement[];
  appStateVisual?: Record<string, unknown>;
  /** True only when the sender intentionally cleared or replaced the entire canvas (e.g. Clear / Restore) */
  replaceAll?: boolean;
}

export type CollabClientMessage =
  | {
      type: 'presence';
      stage: StageMode;
      screenFilePath?: string;
    }
  | {
      type: 'cursor';
      cursor: CollabCursorState | null;
      selectedElementIds?: Record<string, true>;
    }
  | {
      type: 'sketch_ops';
      delta: SketchCrdtDeltaPayload;
    }
  | {
      type: 'ping';
      ts?: number;
    };

export type CollabServerMessage =
  | {
      type: 'hello';
      clientId: string;
      roomKey: string;
      transport: 'ws' | 'sse';
      peers: CollabPresencePeer[];
      serverTime: number;
      latestProjectUpdatedAt?: string;
    }
  | {
      type: 'presence_state';
      peers: CollabPresencePeer[];
    }
  | {
      type: 'cursor';
      clientId: string;
      userId: string;
      userName: string;
      color: CollaboratorColor;
      cursor: CollabCursorState | null;
      selectedElementIds?: Record<string, true>;
      ts: number;
    }
  | {
      type: 'sketch_ops';
      senderClientId: string;
      senderUserId: string;
      senderUserName: string;
      delta: SketchCrdtDeltaPayload;
      ts: number;
    }
  | {
      type: 'project_sync';
      projectId: string;
      senderClientId?: string;
      senderUserId?: string;
      senderUserName?: string;
      updatedAt: string;
      changedKeys?: string[];
      project?: ProjectRecord;
      /**
       * Compact partial patch carrying only mutated project fields when `changedKeys`
       * is a narrow subset (e.g. `sketchSceneJson`, `productGraph`, `name`).
       * Avoids broadcasting unchanged multi-100KB HTML `files` / `messages` / `versions`.
       */
      projectPatch?: Partial<ProjectRecord>;
      ts: number;
    }
  | {
      type: 'comment_sync';
      projectId: string;
      senderClientId?: string;
      senderUserId?: string;
      senderUserName?: string;
      comments: ProjectCommentRecord[];
      updatedAt: string;
      ts: number;
    }
  | {
      type: 'project_deleted';
      projectId: string;
      senderUserId?: string;
      ts: number;
    }
  | {
      type: 'notification';
      notification: NotificationRecord;
      unreadCount?: number;
      ts: number;
    }
  | {
      type: 'notifications_sync';
      unreadCount?: number;
      deletedProjectId?: string;
      deletedCommentId?: string;
      deletedWorkspaceId?: string;
      renamedWorkspaceId?: string;
      workspaceName?: string;
      ts: number;
    }
  | {
      type: 'role_updated';
      workspaceId: string;
      role: WorkspaceRole;
      canWrite: boolean;
      isWorkspaceOwner?: boolean;
      ts: number;
    }
  | {
      type: 'workspace_resources_updated';
      workspaceId: string;
      action?: string;
      resourceId?: string;
      brandKitId?: string;
      senderUserId?: string;
      ts: number;
    }
  | {
      type: 'pong';
      ts: number;
    }
  | {
      type: 'error';
      code: string;
      message: string;
    };

export type NotificationType =
  | 'comment_mention'
  | 'member_added'
  | 'role_changed';

export interface CommentMentionRecord {
  userId: string;
  name: string;
}

export interface NotificationStructuredMeta {
  isPublicShare?: boolean;
  roleLabel?: string;
  subtype?: 'role_changed' | 'ownership_transferred';
}

export interface NotificationRecord {
  id: string;
  userId: string;
  workspaceId: string;
  workspaceName?: string;
  type: NotificationType;
  title: string;
  body: string;
  actorUserId?: string;
  actorName: string;
  projectId?: string;
  projectName?: string;
  screenFilePath?: string;
  commentId?: string;
  /** Optional structured parameters so bilingual notification rendering never relies on fragile bracket parsing */
  meta?: NotificationStructuredMeta;
  readAt: string | null;
  createdAt: string;
}

// ============================================================================
// Deterministic Collaborator Palette (High-Contrast Figma-Style Presence Hues)
// ============================================================================

const COLLABORATOR_PALETTE: readonly CollaboratorColor[] = [
  { background: '#dbeafe', stroke: '#1d4ed8' }, // Cobalt Blue
  { background: '#fce7f3', stroke: '#be185d' }, // Rose Magenta
  { background: '#dcfce7', stroke: '#15803d' }, // Emerald
  { background: '#ffedd5', stroke: '#c2410c' }, // Burnt Orange
  { background: '#ede9fe', stroke: '#6d28d9' }, // Violet
  { background: '#cffafe', stroke: '#0e7490' }, // Teal Cyan
  { background: '#fef3c7', stroke: '#b45309' }, // Warm Amber
  { background: '#fee2e2', stroke: '#b91c1c' }, // Crimson
];

export function computeCollaboratorColor(seed: string): CollaboratorColor {
  const input = (seed || 'peer').trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const idx = (hash >>> 0) % COLLABORATOR_PALETTE.length;
  return COLLABORATOR_PALETTE[idx];
}

// ============================================================================
// Element-Level Sketch CRDT (Excalidraw-Compatible CvRDT Join Semilattice)
// ============================================================================

function isValidCrdtElement(raw: unknown): raw is SketchCrdtElement {
  return Boolean(
    raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      typeof (raw as Record<string, unknown>).id === 'string' &&
      ((raw as Record<string, unknown>).id as string).length > 0
  );
}

function numOr(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

/**
 * Fast structural equality check for parsed JSON sketch elements (zero `JSON.stringify` allocations).
 * Conservative by design: returns `false` on key-count mismatches or excessive nesting so callers
 * safely fall back to canonical `JSON.stringify` / `isTrivialExcalidrawNormalizationDiff`.
 */
export function areJsonValuesDeepEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') {
    return typeof a === 'number' && Number.isNaN(a) && Number.isNaN(b as number);
  }
  if (depth > 8) return false;
  const isArrA = Array.isArray(a);
  if (isArrA !== Array.isArray(b)) return false;
  if (isArrA) {
    const arrA = a as unknown[];
    const arrB = b as unknown[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i += 1) {
      if (!areJsonValuesDeepEqual(arrA[i], arrB[i], depth + 1)) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  let countA = 0;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    const va = objA[k];
    if (va === undefined) continue;
    countA += 1;
    if (!areJsonValuesDeepEqual(va, objB[k], depth + 1)) return false;
  }
  let countB = 0;
  for (let i = 0; i < keysB.length; i += 1) {
    if (objB[keysB[i]] !== undefined) countB += 1;
  }
  return countA === countB;
}

/**
 * Deterministic total-order tie-breaking between two versions of the SAME sketch element id.
 * Strictly commutative, associative, and idempotent (true CvRDT join semilattice):
 *   1. Higher `version` wins.
 *   2. Equal `version`: when both have `versionNonce`, LOWER `versionNonce` wins
 *      (100% identical to `@excalidraw/excalidraw`'s `reconcileElements` rule so
 *      server persistence and browser Excalidraw canvases ALWAYS converge identically!).
 *   3. If one is hydrated (`versionNonce` present) and the other is a raw skeleton, hydrated wins.
 *   4. Higher `updated` timestamp wins.
 *   5. Deletion tombstone (`isDeleted: true`) beats non-deleted at identical clock metadata.
 *   6. Stable canonical JSON string comparison as ultimate deterministic tie-break.
 */
export function pickWinningSketchElement(
  a: SketchCrdtElement,
  b: SketchCrdtElement
): SketchCrdtElement {
  if (a === b) return a;

  const verA = numOr(a.version, 0);
  const verB = numOr(b.version, 0);
  if (verA !== verB) {
    return verA > verB ? a : b;
  }

  const hasNonceA = typeof a.versionNonce === 'number' && Number.isFinite(a.versionNonce);
  const hasNonceB = typeof b.versionNonce === 'number' && Number.isFinite(b.versionNonce);
  if (hasNonceA && hasNonceB && a.versionNonce !== b.versionNonce) {
    // Matches Excalidraw reconcileElements: smaller versionNonce wins on equal version
    return (a.versionNonce as number) < (b.versionNonce as number) ? a : b;
  }
  if (hasNonceA !== hasNonceB) {
    return hasNonceA ? a : b;
  }

  const updA = numOr(a.updated, 0);
  const updB = numOr(b.updated, 0);
  if (updA !== updB) {
    return updA > updB ? a : b;
  }

  const delA = Boolean(a.isDeleted);
  const delB = Boolean(b.isDeleted);
  if (delA !== delB) {
    return delA ? a : b;
  }

  // Fast path: structurally identical elements need zero JSON.stringify allocations
  if (areJsonValuesDeepEqual(a, b)) {
    return a;
  }

  // Final deterministic tie-break so pick(a, b) === pick(b, a) always holds
  const strA = JSON.stringify(a);
  const strB = JSON.stringify(b);
  return strA >= strB ? a : b;
}

export const SLIM_SKETCH_ELEMENT_PATCH_FLAG = '__slim' as const;

export function isSlimSketchElementPatch(
  raw: unknown
): raw is SketchCrdtElement & { [SLIM_SKETCH_ELEMENT_PATCH_FLAG]: true } {
  return Boolean(
    isValidCrdtElement(raw) &&
      (raw as Record<string, unknown>)[SLIM_SKETCH_ELEMENT_PATCH_FLAG] === true
  );
}

export function stripSlimSketchElementPatchFlag(el: SketchCrdtElement): SketchCrdtElement {
  if (el[SLIM_SKETCH_ELEMENT_PATCH_FLAG] !== true) return el;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(el)) {
    if (key === SLIM_SKETCH_ELEMENT_PATCH_FLAG) continue;
    out[key] = el[key];
  }
  return out as SketchCrdtElement;
}

function haveIdenticalSketchCrdtClock(a: SketchCrdtElement, b: SketchCrdtElement): boolean {
  return (
    numOr(a.version, 0) === numOr(b.version, 0) &&
    a.versionNonce === b.versionNonce &&
    numOr(a.updated, 0) === numOr(b.updated, 0) &&
    Boolean(a.isDeleted) === Boolean(b.isDeleted)
  );
}

/**
 * Tracks in-memory elements created by expanding a `__slim: true` geometry patch onto an older
 * local base element without polluting serialized JSON keys. If a gesture-end authoritative full
 * element later arrives at the exact same `(version, versionNonce, updated, isDeleted)` clock,
 * the authoritative full element deterministically wins over the slim-derived approximation.
 */
const slimDerivedSketchElements = new WeakSet<SketchCrdtElement>();

/**
 * Commutative CvRDT element join that also understands compact mid-gesture slim geometry patches
 * (`__slim: true`), expanding slim patches onto full elements without wiping non-geometry styles
 * (`type`, `strokeColor`, `backgroundColor`, `roundness`, etc.) and stripping `__slim`.
 */
export function mergeCrdtSketchElementOrSlimPatch(
  a: SketchCrdtElement,
  b: SketchCrdtElement
): SketchCrdtElement {
  if (a === b) return a;
  const slimA = isSlimSketchElementPatch(a);
  const slimB = isSlimSketchElementPatch(b);
  if (!slimA && !slimB) {
    if (haveIdenticalSketchCrdtClock(a, b)) {
      const derivedA = slimDerivedSketchElements.has(a);
      const derivedB = slimDerivedSketchElements.has(b);
      if (derivedA !== derivedB) {
        return derivedA ? b : a;
      }
    }
    return pickWinningSketchElement(a, b);
  }
  if (slimA && slimB) {
    const winner = pickWinningSketchElement(a, b);
    return winner === b
      ? ({ ...a, ...b, [SLIM_SKETCH_ELEMENT_PATCH_FLAG]: true } as SketchCrdtElement)
      : ({ ...b, ...a, [SLIM_SKETCH_ELEMENT_PATCH_FLAG]: true } as SketchCrdtElement);
  }
  if (!slimA && slimB) {
    if (haveIdenticalSketchCrdtClock(a, b)) return a;
    const expandedB: SketchCrdtElement = { ...a, ...stripSlimSketchElementPatchFlag(b) };
    const winner = pickWinningSketchElement(a, expandedB);
    if (winner === expandedB) {
      slimDerivedSketchElements.add(expandedB);
    }
    return winner;
  }
  if (haveIdenticalSketchCrdtClock(a, b)) return b;
  const expandedA: SketchCrdtElement = { ...b, ...stripSlimSketchElementPatchFlag(a) };
  const winner = pickWinningSketchElement(expandedA, b);
  if (winner === expandedA) {
    slimDerivedSketchElements.add(expandedA);
  }
  return winner;
}

/**
 * Merges two Excalidraw element arrays at the individual element level using a CvRDT join.
 * - Concurrent edits to DIFFERENT elements are 100% preserved losslessly.
 * - Concurrent edits to the SAME element converge deterministically across all peers and server.
 * - Slim mid-gesture geometry patches (`__slim: true`) expand onto existing elements without wiping styles,
 *   while orphan typeless slim patches (missing a base element) are safely dropped.
 * - Tombstones (`isDeleted: true`) are preserved so deletions never get resurrected by stale peers.
 * - Preserves fractional index z-order when elements carry Excalidraw `index` strings.
 */
export function mergeSketchElementsCrdt(
  baseElements: readonly unknown[],
  incomingElements: readonly unknown[]
): SketchCrdtElement[] {
  const byId = new Map<string, SketchCrdtElement>();
  const orderHints = new Map<string, number>();
  let orderCounter = 0;

  const ingest = (list: readonly unknown[]) => {
    for (const raw of list) {
      if (!isValidCrdtElement(raw)) continue;
      if (!orderHints.has(raw.id)) {
        orderHints.set(raw.id, orderCounter++);
      }
      const existing = byId.get(raw.id);
      if (!existing) {
        byId.set(raw.id, raw);
      } else {
        byId.set(raw.id, mergeCrdtSketchElementOrSlimPatch(existing, raw));
      }
    }
  };

  ingest(baseElements);
  ingest(incomingElements);

  const merged: SketchCrdtElement[] = [];
  for (const el of byId.values()) {
    if (isSlimSketchElementPatch(el)) {
      if (typeof el.type === 'string' && el.type.length > 0) {
        merged.push(stripSlimSketchElementPatchFlag(el));
      }
      continue;
    }
    merged.push(el);
  }

  // Preserve fractional index ordering when all or most elements carry valid Excalidraw `index` strings
  const hasFractionalIndex = (el: SketchCrdtElement): boolean =>
    typeof el.index === 'string' && el.index.length > 0;
  const indexedCount = merged.filter(hasFractionalIndex).length;
  if (indexedCount >= 2) {
    merged.sort((a, b) => {
      const idxA = hasFractionalIndex(a) ? (a.index as string) : null;
      const idxB = hasFractionalIndex(b) ? (b.index as string) : null;
      if (idxA !== null && idxB !== null && idxA !== idxB) {
        return idxA < idxB ? -1 : 1;
      }
      if (idxA !== null && idxB === null) return -1;
      if (idxA === null && idxB !== null) return 1;
      const ordA = orderHints.get(a.id) ?? 0;
      const ordB = orderHints.get(b.id) ?? 0;
      if (ordA !== ordB) return ordA - ordB;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  return merged;
}

/**
 * Computes the minimal list of changed/added/newly-deleted elements between two Excalidraw scenes
 * for low-latency WebSocket broadcast during live dragging/drawing.
 */
export function diffSketchElementsForBroadcast(
  prevElements: readonly unknown[],
  nextElements: readonly unknown[]
): SketchCrdtElement[] {
  const prevById = new Map<string, SketchCrdtElement>();
  for (const raw of prevElements) {
    if (isValidCrdtElement(raw)) {
      prevById.set(raw.id, raw);
    }
  }

  const nextById = new Map<string, SketchCrdtElement>();
  const delta: SketchCrdtElement[] = [];

  for (const raw of nextElements) {
    if (!isValidCrdtElement(raw)) continue;
    nextById.set(raw.id, raw);
    const prev = prevById.get(raw.id);
    if (!prev) {
      delta.push(raw);
      continue;
    }
    if (
      prev.version !== raw.version ||
      prev.versionNonce !== raw.versionNonce ||
      Boolean(prev.isDeleted) !== Boolean(raw.isDeleted) ||
      prev.x !== raw.x ||
      prev.y !== raw.y ||
      prev.width !== raw.width ||
      prev.height !== raw.height ||
      prev.text !== raw.text
    ) {
      delta.push(raw);
    }
  }

  // Synthesize tombstones if an element disappeared from `nextElements` without an explicit isDeleted record
  const now = Date.now();
  for (const [id, prev] of prevById.entries()) {
    if (!nextById.has(id) && !prev.isDeleted) {
      delta.push({
        ...prev,
        isDeleted: true,
        version: numOr(prev.version, 0) + 1,
        versionNonce: Math.floor(Math.random() * 2_000_000_000),
        updated: now,
      });
    }
  }

  return delta;
}

export interface MergeSketchSceneCrdtResult {
  json: string;
  /**
   * True ONLY when `existingJson` actually contributed an element, winning element version,
   * or binary file not already present/superseded in `incomingJson` (i.e. a genuine concurrent merge).
   */
  mergedFromExisting: boolean;
}

/**
 * Merges two serialized Excalidraw `sketchSceneJson` documents at the CRDT element level
 * while reporting whether `existingJson` actually contributed concurrent changes (`mergedFromExisting`).
 * When `incomingJson` cleanly supersedes `existingJson` (normal single-user save), preserves
 * `incomingJson` verbatim and returns `mergedFromExisting: false` so clients avoid spurious
 * post-save re-hydration & re-renders.
 */
export function mergeSketchSceneJsonCrdtWithMeta(
  existingJson: string | null | undefined,
  incomingJson: string | null | undefined
): MergeSketchSceneCrdtResult {
  const safeParse = (
    raw: string | null | undefined
  ): {
    type?: unknown;
    version?: unknown;
    source?: unknown;
    elements: unknown[];
    appState: Record<string, unknown> | null;
    files: Record<string, unknown>;
  } => {
    if (!raw || typeof raw !== 'string') {
      return { elements: [], appState: null, files: {} };
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return {
        type: parsed.type,
        version: parsed.version,
        source: parsed.source,
        elements: Array.isArray(parsed.elements) ? parsed.elements : [],
        appState:
          parsed.appState && typeof parsed.appState === 'object' && !Array.isArray(parsed.appState)
            ? (parsed.appState as Record<string, unknown>)
            : null,
        files:
          parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)
            ? (parsed.files as Record<string, unknown>)
            : {},
      };
    } catch {
      return { elements: [], appState: null, files: {} };
    }
  };

  if (existingJson && incomingJson && existingJson === incomingJson) {
    return { json: incomingJson, mergedFromExisting: false };
  }

  const baseDoc = safeParse(existingJson);
  const incDoc = safeParse(incomingJson);

  // Check if incoming has raw skeleton elements without IDs; if so, preserve incoming verbatim
  const incomingHasUnkeyedRaw = incDoc.elements.some(
    (el) => el && typeof el === 'object' && typeof (el as Record<string, unknown>).id !== 'string'
  );
  if (incomingHasUnkeyedRaw) {
    return {
      json:
        typeof incomingJson === 'string' && incomingJson.trim()
          ? incomingJson
          : JSON.stringify(incDoc),
      mergedFromExisting: false,
    };
  }

  const incById = new Map<string, SketchCrdtElement>();
  let incomingHasSlimPatch = false;
  for (const raw of incDoc.elements) {
    if (isValidCrdtElement(raw)) {
      if (isSlimSketchElementPatch(raw)) {
        incomingHasSlimPatch = true;
      }
      const prev = incById.get(raw.id);
      incById.set(raw.id, prev ? mergeCrdtSketchElementOrSlimPatch(prev, raw) : raw);
    }
  }

  let mergedFromExisting = false;
  for (const raw of baseDoc.elements) {
    if (!isValidCrdtElement(raw)) continue;
    const incEl = incById.get(raw.id);
    if (!incEl) {
      mergedFromExisting = true;
      break;
    }
    if (isSlimSketchElementPatch(incEl)) {
      mergedFromExisting = true;
      break;
    }
    // Fast path: unchanged elements at identical CRDT clock + equal payload skip JSON.stringify & normalization checks
    if (
      numOr(raw.version, 0) === numOr(incEl.version, 0) &&
      raw.versionNonce === incEl.versionNonce &&
      numOr(raw.updated, 0) === numOr(incEl.updated, 0) &&
      Boolean(raw.isDeleted) === Boolean(incEl.isDeleted) &&
      areJsonValuesDeepEqual(raw, incEl)
    ) {
      continue;
    }
    const winner = pickWinningSketchElement(raw, incEl);
    if (winner !== incEl && winner === raw) {
      // Only treat as mergedFromExisting if existing genuinely differs from incoming (not merely
      // Excalidraw 0.18 runtime normalization like `boundElements: null` -> `[]` at identical CRDT clock).
      if (
        (numOr(raw.version, 0) !== numOr(incEl.version, 0) ||
          raw.versionNonce !== incEl.versionNonce ||
          Boolean(raw.isDeleted) !== Boolean(incEl.isDeleted) ||
          !isTrivialExcalidrawNormalizationDiff(raw, incEl))
      ) {
        mergedFromExisting = true;
        break;
      }
    }
  }

  if (!mergedFromExisting) {
    for (const fileId of Object.keys(baseDoc.files)) {
      if (!(fileId in incDoc.files)) {
        mergedFromExisting = true;
        break;
      }
    }
  }

  if (
    !mergedFromExisting &&
    !incomingHasSlimPatch &&
    typeof incomingJson === 'string' &&
    incomingJson.trim()
  ) {
    return { json: incomingJson, mergedFromExisting: false };
  }

  const mergedElements = mergeSketchElementsCrdt(baseDoc.elements, incDoc.elements);
  const mergedFiles: Record<string, unknown> = {
    ...baseDoc.files,
    ...incDoc.files,
  };
  const mergedAppState: Record<string, unknown> | null =
    baseDoc.appState || incDoc.appState
      ? sanitizePersistedSketchAppState({
          ...(baseDoc.appState || {}),
          ...(incDoc.appState || {}),
        }).appState
      : null;

  const docType = typeof incDoc.type === 'string' ? incDoc.type : typeof baseDoc.type === 'string' ? baseDoc.type : undefined;
  const docVersion = typeof incDoc.version === 'number' ? incDoc.version : typeof baseDoc.version === 'number' ? baseDoc.version : undefined;
  const docSource = typeof incDoc.source === 'string' ? incDoc.source : typeof baseDoc.source === 'string' ? baseDoc.source : undefined;

  return {
    json: JSON.stringify({
      ...(docType !== undefined ? { type: docType } : {}),
      ...(docVersion !== undefined ? { version: docVersion } : {}),
      ...(docSource !== undefined ? { source: docSource } : {}),
      elements: mergedElements,
      appState: mergedAppState,
      files: mergedFiles,
    }),
    mergedFromExisting,
  };
}

/**
 * Merges two serialized Excalidraw `sketchSceneJson` documents at the CRDT element level
 * while merging binary `files` maps and preserving visual `appState` settings.
 */
export function mergeSketchSceneJsonCrdt(
  existingJson: string | null | undefined,
  incomingJson: string | null | undefined
): string {
  return mergeSketchSceneJsonCrdtWithMeta(existingJson, incomingJson).json;
}

export type SketchElementFieldPatch = {
  id: string;
  [key: string]: unknown;
};

export interface CompactSketchKeepaliveDelta {
  elements: SketchElementFieldPatch[];
  appStateVisual?: Record<string, unknown>;
}

const VISUAL_APP_STATE_KEYS = [
  'viewBackgroundColor',
  'gridModeEnabled',
  'gridSize',
  'gridStep',
] as const;

function isEmptyNullableArray(v: unknown): boolean {
  return v === null || v === undefined || (Array.isArray(v) && v.length === 0);
}

function isTrivialExcalidrawNormalizationDiff(
  a: SketchCrdtElement,
  b: SketchCrdtElement
): boolean {
  if (
    numOr(a.version, 0) !== numOr(b.version, 0) ||
    a.versionNonce !== b.versionNonce ||
    numOr(a.updated, 0) !== numOr(b.updated, 0) ||
    Boolean(a.isDeleted) !== Boolean(b.isDeleted)
  ) {
    return false;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const va = a[k];
    const vb = b[k];
    if (va === vb) continue;
    if ((k === 'boundElements' || k === 'groupIds') && isEmptyNullableArray(va) && isEmptyNullableArray(vb)) {
      continue;
    }
    if (!shallowValueEq(va, vb)) return false;
  }
  return true;
}

function shallowValueEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Computes a minimal field-level CRDT element delta between `baseJson` (last server-persisted
 * sketch) and `incomingJson` (latest local sketch) so `pagehide` / tab-close `keepalive` saves
 * stay well below Chrome's hard 64 KiB `fetch(..., { keepalive: true })` limit even on 150+
 * element sketches (e.g., ~16 KB for a Select-All drag of 148 elements vs 126 KB full JSON).
 * Returns `null` if either document cannot be parsed as a valid Excalidraw JSON scene or if
 * incoming contains unkeyed raw skeleton elements.
 */
export function buildCompactSketchKeepaliveDelta(
  baseJson: string | null | undefined,
  incomingJson: string | null | undefined
): CompactSketchKeepaliveDelta | null {
  if (!incomingJson || typeof incomingJson !== 'string') return null;
  let incDoc: Record<string, unknown>;
  try {
    incDoc = JSON.parse(incomingJson) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!incDoc || typeof incDoc !== 'object' || !Array.isArray(incDoc.elements)) return null;
  const incomingHasUnkeyed = incDoc.elements.some(
    (el) => !isValidCrdtElement(el)
  );
  if (incomingHasUnkeyed) return null;

  const baseById = new Map<string, SketchCrdtElement>();
  let baseAppState: Record<string, unknown> | null = null;
  let baseFiles: Record<string, unknown> = {};
  if (baseJson && typeof baseJson === 'string') {
    try {
      const parsedBase = JSON.parse(baseJson) as Record<string, unknown>;
      if (parsedBase && typeof parsedBase === 'object' && Array.isArray(parsedBase.elements)) {
        for (const el of parsedBase.elements) {
          if (isValidCrdtElement(el)) {
            baseById.set(el.id, el);
          }
        }
      }
      if (
        parsedBase &&
        typeof parsedBase.appState === 'object' &&
        parsedBase.appState !== null &&
        !Array.isArray(parsedBase.appState)
      ) {
        baseAppState = parsedBase.appState as Record<string, unknown>;
      }
      if (
        parsedBase &&
        typeof parsedBase.files === 'object' &&
        parsedBase.files !== null &&
        !Array.isArray(parsedBase.files)
      ) {
        baseFiles = parsedBase.files as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else {
    return null;
  }

  // If binary files were added, keepalive delta does not carry binary blobs; fall back cleanly.
  if (
    incDoc.files &&
    typeof incDoc.files === 'object' &&
    !Array.isArray(incDoc.files) &&
    Object.keys(incDoc.files as Record<string, unknown>).length > 0
  ) {
    for (const fileId of Object.keys(incDoc.files as Record<string, unknown>)) {
      if (!(fileId in baseFiles)) return null;
    }
  }

  const patches: SketchElementFieldPatch[] = [];
  const seenIds = new Set<string>();
  for (const raw of incDoc.elements) {
    if (!isValidCrdtElement(raw)) continue;
    seenIds.add(raw.id);
    const prev = baseById.get(raw.id);
    if (!prev) {
      patches.push(raw);
      continue;
    }
    // If an existing optional property was physically removed (not merely set to null), fall back
    // to full scene so server-side `{ ...existing, ...patch }` cannot retain stale fields.
    for (const prevKey of Object.keys(prev)) {
      if (prev[prevKey] !== undefined && !(prevKey in raw)) {
        return null;
      }
    }
    const diff: SketchElementFieldPatch = { id: raw.id };
    let changed = false;
    for (const key of Object.keys(raw)) {
      if (key === 'id') continue;
      if (
        (key === 'boundElements' || key === 'groupIds') &&
        isEmptyNullableArray(prev[key]) &&
        isEmptyNullableArray(raw[key])
      ) {
        continue;
      }
      if (!shallowValueEq(prev[key], raw[key])) {
        diff[key] = raw[key];
        changed = true;
      }
    }
    if (changed) {
      // Always include monotonic CRDT clock metadata so server tie-breaking matches full merge
      if (typeof raw.version === 'number') diff.version = raw.version;
      if (typeof raw.versionNonce === 'number') diff.versionNonce = raw.versionNonce;
      if (typeof raw.updated === 'number') diff.updated = raw.updated;
      if (typeof raw.isDeleted === 'boolean' && raw.isDeleted !== Boolean(prev.isDeleted)) {
        diff.isDeleted = raw.isDeleted;
      }
      patches.push(diff);
    }
  }

  // If any previously live element vanished completely without an `isDeleted: true` tombstone
  // (e.g., canvas clear or structural replacement), fall back to full scene upload.
  for (const [id, prev] of baseById.entries()) {
    if (!prev.isDeleted && !seenIds.has(id)) {
      return null;
    }
  }

  let appStateVisual: Record<string, unknown> | undefined;
  const incAppState =
    incDoc.appState && typeof incDoc.appState === 'object' && !Array.isArray(incDoc.appState)
      ? (incDoc.appState as Record<string, unknown>)
      : null;
  if (incAppState) {
    const visualDiff: Record<string, unknown> = {};
    let visualChanged = false;
    for (const k of VISUAL_APP_STATE_KEYS) {
      if (k in incAppState && !shallowValueEq(baseAppState?.[k], incAppState[k])) {
        visualDiff[k] = incAppState[k];
        visualChanged = true;
      }
    }
    if (visualChanged) {
      appStateVisual = visualDiff;
    }
  }

  return {
    elements: patches,
    ...(appStateVisual ? { appStateVisual } : {}),
  };
}

/**
 * Applies minimal field-level CRDT element patches onto an existing serialized Excalidraw scene
 * using `pickWinningSketchElement` so stale/out-of-order keepalive patches NEVER revert newer edits.
 */
export function applySketchElementPatchesCrdt(
  existingJson: string | null | undefined,
  patches: readonly SketchElementFieldPatch[],
  appStateVisual?: Record<string, unknown> | null
): MergeSketchSceneCrdtResult {
  let doc: {
    type?: unknown;
    version?: unknown;
    source?: unknown;
    elements: unknown[];
    appState: Record<string, unknown> | null;
    files: Record<string, unknown>;
  } = {
    type: 'excalidraw',
    version: 2,
    source: 'hidesign/sketch',
    elements: [],
    appState: null,
    files: {},
  };

  let parsedExistingOk = false;
  if (existingJson && typeof existingJson === 'string') {
    try {
      const parsed = JSON.parse(existingJson) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedExistingOk = true;
        doc = {
          type: parsed.type,
          version: parsed.version,
          source: parsed.source,
          elements: Array.isArray(parsed.elements) ? parsed.elements : [],
          appState:
            parsed.appState && typeof parsed.appState === 'object' && !Array.isArray(parsed.appState)
              ? (parsed.appState as Record<string, unknown>)
              : null,
          files:
            parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)
              ? (parsed.files as Record<string, unknown>)
              : {},
        };
      }
    } catch {
      // fall back to empty envelope
    }
  }

  const byId = new Map<string, SketchCrdtElement>();
  for (const el of doc.elements) {
    if (isValidCrdtElement(el)) {
      byId.set(el.id, el);
    }
  }

  const incomingElements: SketchCrdtElement[] = [];
  let mergedFromExisting = false;
  for (const patch of patches) {
    if (!isValidCrdtElement(patch)) continue;
    const isSlim = isSlimSketchElementPatch(patch);
    const cleanPatch = isSlim ? stripSlimSketchElementPatchFlag(patch) : patch;
    const existing = byId.get(patch.id);
    if (existing) {
      const candidate: SketchCrdtElement = { ...existing, ...cleanPatch };
      const winner = pickWinningSketchElement(existing, candidate);
      if (winner === existing && winner !== candidate) {
        mergedFromExisting = true;
      } else if (!areJsonValuesDeepEqual(existing, candidate)) {
        incomingElements.push(candidate);
        byId.set(patch.id, candidate);
      }
    } else if (!isSlim && typeof cleanPatch.type === 'string' && cleanPatch.type.length > 0) {
      incomingElements.push(cleanPatch);
      byId.set(patch.id, cleanPatch);
    }
  }

  const hasAppStatePatch = Boolean(
    appStateVisual && typeof appStateVisual === 'object' && Object.keys(appStateVisual).length > 0
  );
  if (
    parsedExistingOk &&
    typeof existingJson === 'string' &&
    existingJson.trim() &&
    incomingElements.length === 0 &&
    !hasAppStatePatch
  ) {
    return { json: existingJson, mergedFromExisting };
  }

  const mergedElements =
    incomingElements.length > 0
      ? mergeSketchElementsCrdt(doc.elements, incomingElements)
      : doc.elements;

  const mergedAppState = hasAppStatePatch
    ? sanitizePersistedSketchAppState({
        ...(doc.appState || {}),
        ...(appStateVisual as Record<string, unknown>),
      }).appState
    : sanitizePersistedSketchAppState(doc.appState).appState;

  return {
    json: JSON.stringify({
      ...(doc.type !== undefined ? { type: doc.type } : {}),
      ...(doc.version !== undefined ? { version: doc.version } : {}),
      ...(doc.source !== undefined ? { source: doc.source } : {}),
      elements: mergedElements,
      appState: mergedAppState,
      files: doc.files,
    }),
    mergedFromExisting,
  };
}

// ============================================================================
// Three-Way Line-Level Text / HTML Merge (Eliminates Blind Last-Write-Wins)
// ============================================================================

interface TextHunk {
  baseStart: number;
  baseEnd: number;
  lines: string[];
}

function splitLinesPreserve(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, '\n').split('\n');
}

/**
 * Computes line-level diff hunks from `base` to `target` using suffix/prefix trimming + LCS.
 * Falls back cleanly to a single whole-document hunk for giant minified files (> 4000 lines).
 */
function computeLineDiffHunks(baseLines: string[], targetLines: string[]): TextHunk[] {
  let prefix = 0;
  const minLen = Math.min(baseLines.length, targetLines.length);
  while (prefix < minLen && baseLines[prefix] === targetLines[prefix]) {
    prefix += 1;
  }

  let baseTail = baseLines.length;
  let targetTail = targetLines.length;
  while (
    baseTail > prefix &&
    targetTail > prefix &&
    baseLines[baseTail - 1] === targetLines[targetTail - 1]
  ) {
    baseTail -= 1;
    targetTail -= 1;
  }

  if (prefix === baseTail && prefix === targetTail) {
    return [];
  }

  const midBase = baseLines.slice(prefix, baseTail);
  const midTarget = targetLines.slice(prefix, targetTail);

  // Guard quadratic DP cost for extreme files while staying exact for typical HTML prototypes (<2500 lines)
  if (midBase.length * midTarget.length > 4_000_000) {
    return [
      {
        baseStart: prefix,
        baseEnd: baseTail,
        lines: midTarget,
      },
    ];
  }

  const m = midBase.length;
  const n = midTarget.length;
  const dp = new Int32Array((m + 1) * (n + 1));
  const stride = n + 1;

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOff = i * stride;
    const nextRowOff = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (midBase[i] === midTarget[j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
      } else {
        const down = dp[nextRowOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const hunks: TextHunk[] = [];
  let i = 0;
  let j = 0;

  while (i < m || j < n) {
    if (i < m && j < n && midBase[i] === midTarget[j]) {
      i += 1;
      j += 1;
      continue;
    }

    const startI = i;
    const startJ = j;
    while (i < m || j < n) {
      if (i < m && j < n && midBase[i] === midTarget[j]) {
        break;
      }
      if (i < m && (j === n || dp[(i + 1) * stride + j] >= dp[i * stride + j + 1])) {
        i += 1;
      } else {
        j += 1;
      }
    }

    hunks.push({
      baseStart: prefix + startI,
      baseEnd: prefix + i,
      lines: midTarget.slice(startJ, j),
    });
  }

  return hunks;
}

function linesEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface ThreeWayMergeResult {
  merged: string;
  /** True when both sides edited the exact same overlapping line range differently */
  hasConflict: boolean;
  /** True when edits from both server and incoming were combined cleanly */
  combinedBothSides: boolean;
}

/**
 * Performs a deterministic 3-way line-level merge between:
 * - `base`: the common ancestor content the incoming client started editing from
 * - `current`: the latest persisted server content (containing concurrent teammate edits)
 * - `incoming`: the incoming client's updated content
 *
 * When both sides touched disjoint regions (e.g., User A edited header, User B edited footer),
 * BOTH changes merge cleanly into a valid HTML document (`hasConflict: false`, `combinedBothSides: true`).
 * When both sides edited overlapping lines differently, `hasConflict: true` is returned and
 * the incoming edit is chosen deterministically (while the caller archives `current` into Version History
 * so zero concurrent work is ever lost!).
 */
export function threeWayMergeText(
  base: string,
  current: string,
  incoming: string
): ThreeWayMergeResult {
  if (incoming === current) {
    return { merged: current, hasConflict: false, combinedBothSides: false };
  }
  if (current === base) {
    return { merged: incoming, hasConflict: false, combinedBothSides: false };
  }
  if (incoming === base) {
    return { merged: current, hasConflict: false, combinedBothSides: false };
  }
  if (
    base.includes('data-od-direct-edits') ||
    current.includes('data-od-direct-edits') ||
    incoming.includes('data-od-direct-edits')
  ) {
    const structured = threeWayMergeWithDirectEdits(base, current, incoming);
    if (structured) return structured;
  }
  const core = threeWayMergeTextCore(base, current, incoming);
  return {
    merged: core.merged,
    hasConflict: core.hasConflict,
    combinedBothSides: core.combinedBothSides,
  };
}

interface ThreeWayCoreResult extends ThreeWayMergeResult {
  appliedCurrent: boolean;
  appliedIncoming: boolean;
}

const DIRECT_EDITS_SCRIPT_TAG_RE =
  /<script\b[^>]*\bdata-od-direct-edits\b[^>]*>[\s\S]*?<\/script>/i;
const DIRECT_EDITS_OPS_BLOCK_RE =
  /\/\*__OD_OPS_START__\*\/\s*var __OD_DIRECT_EDIT_OPS__\s*=\s*(\[[\s\S]*?\]);\s*\/\*__OD_OPS_END__\*\//;

function splitDirectEditsScript(html: string): {
  bodyHtml: string;
  scriptTag: string | null;
  opsMap: Map<string, Record<string, unknown>> | null;
} {
  const match = html.match(DIRECT_EDITS_SCRIPT_TAG_RE);
  if (!match) {
    return { bodyHtml: html, scriptTag: null, opsMap: new Map() };
  }
  const scriptTag = match[0];
  const opsMatch = scriptTag.match(DIRECT_EDITS_OPS_BLOCK_RE);
  if (!opsMatch?.[1]) {
    return { bodyHtml: html, scriptTag, opsMap: null };
  }
  try {
    const parsed = JSON.parse(opsMatch[1]);
    if (!Array.isArray(parsed)) return { bodyHtml: html, scriptTag, opsMap: null };
    const opsMap = new Map<string, Record<string, unknown>>();
    for (const item of parsed) {
      if (item && typeof item === 'object' && typeof item.id === 'string' && item.id) {
        opsMap.set(item.id, item as Record<string, unknown>);
      }
    }
    const bodyHtml = html.replace(DIRECT_EDITS_SCRIPT_TAG_RE, '');
    return { bodyHtml, scriptTag, opsMap };
  } catch {
    return { bodyHtml: html, scriptTag, opsMap: null };
  }
}

function safeDirectEditOpJsonLine(op: Record<string, unknown>): string {
  return JSON.stringify(op)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function mergeRecordSubMapThreeWay(
  baseRec: Record<string, string> | undefined,
  curRec: Record<string, string> | undefined,
  incRec: Record<string, string> | undefined
): {
  merged: Record<string, string> | undefined;
  appliedCurrent: boolean;
  appliedIncoming: boolean;
  hasConflict: boolean;
} {
  if (!baseRec && !curRec && !incRec) {
    return { merged: undefined, appliedCurrent: false, appliedIncoming: false, hasConflict: false };
  }
  const keys = Array.from(
    new Set([
      ...Object.keys(baseRec || {}),
      ...Object.keys(curRec || {}),
      ...Object.keys(incRec || {}),
    ])
  ).sort();
  const out: Record<string, string> = {};
  let appliedCurrent = false;
  let appliedIncoming = false;
  let hasConflict = false;

  for (const k of keys) {
    const bVal = baseRec?.[k];
    const cVal = curRec?.[k];
    const iVal = incRec?.[k];
    if (cVal === iVal) {
      if (iVal !== undefined) out[k] = iVal;
      if (cVal !== bVal) {
        appliedCurrent = true;
        appliedIncoming = true;
      }
    } else if (cVal === bVal) {
      if (iVal !== undefined) out[k] = iVal;
      appliedIncoming = true;
    } else if (iVal === bVal) {
      if (cVal !== undefined) out[k] = cVal;
      appliedCurrent = true;
    } else {
      hasConflict = true;
      if (iVal !== undefined) out[k] = iVal;
      appliedIncoming = true;
    }
  }

  return {
    merged: Object.keys(out).length > 0 ? out : undefined,
    appliedCurrent,
    appliedIncoming,
    hasConflict,
  };
}

function threeWayMergeWithDirectEdits(
  base: string,
  current: string,
  incoming: string
): ThreeWayMergeResult | null {
  const sBase = splitDirectEditsScript(base);
  const sCur = splitDirectEditsScript(current);
  const sInc = splitDirectEditsScript(incoming);
  if (!sBase.opsMap || !sCur.opsMap || !sInc.opsMap) return null;

  const templateScript = sInc.scriptTag || sCur.scriptTag || sBase.scriptTag;
  if (!templateScript) return null;

  const bodyCore = threeWayMergeTextCore(sBase.bodyHtml, sCur.bodyHtml, sInc.bodyHtml);

  const allIds = Array.from(
    new Set([...sBase.opsMap.keys(), ...sCur.opsMap.keys(), ...sInc.opsMap.keys()])
  ).sort();
  const mergedOps: Array<Record<string, unknown>> = [];
  let opsAppliedCur = false;
  let opsAppliedInc = false;
  let opsConflict = false;

  for (const id of allIds) {
    const bOp = sBase.opsMap.get(id);
    const cOp = sCur.opsMap.get(id);
    const iOp = sInc.opsMap.get(id);
    const bJson = bOp ? JSON.stringify(bOp) : null;
    const cJson = cOp ? JSON.stringify(cOp) : null;
    const iJson = iOp ? JSON.stringify(iOp) : null;

    if (cJson === iJson) {
      if (iOp) mergedOps.push(iOp);
      if (cJson !== bJson) {
        opsAppliedCur = true;
        opsAppliedInc = true;
      }
      continue;
    }
    if (cJson === bJson) {
      if (iOp) mergedOps.push(iOp);
      opsAppliedInc = true;
      continue;
    }
    if (iJson === bJson) {
      if (cOp) mergedOps.push(cOp);
      opsAppliedCur = true;
      continue;
    }

    // Both sides modified the same op.id relative to base:
    if (!cOp || !iOp || Boolean(cOp.removed) || Boolean(iOp.removed)) {
      opsConflict = true;
      if (iOp) mergedOps.push(iOp);
      opsAppliedInc = true;
      continue;
    }

    // Merge disjoint fields (e.g. concurrent style + text edits on the same dynamic element)
    const combined: Record<string, unknown> = { id };
    for (const metaKey of [
      'tag',
      'cls',
      'itemKey',
      'beforeText',
      'beforeSegments',
      'beforeStyles',
      'beforeAttrs',
    ] as const) {
      const metaVal = iOp[metaKey] ?? cOp[metaKey] ?? bOp?.[metaKey];
      if (metaVal !== undefined) combined[metaKey] = metaVal;
    }
    for (const scalarKey of ['text', 'outerHtml'] as const) {
      const bv = bOp?.[scalarKey];
      const cv = cOp[scalarKey];
      const iv = iOp[scalarKey];
      if (cv === iv) {
        if (iv !== undefined) combined[scalarKey] = iv;
        if (cv !== bv) {
          opsAppliedCur = true;
          opsAppliedInc = true;
        }
      } else if (cv === bv) {
        if (iv !== undefined) combined[scalarKey] = iv;
        opsAppliedInc = true;
      } else if (iv === bv) {
        if (cv !== undefined) combined[scalarKey] = cv;
        opsAppliedCur = true;
      } else {
        opsConflict = true;
        if (iv !== undefined) combined[scalarKey] = iv;
        opsAppliedInc = true;
      }
    }
    for (const mapKey of ['textSegments', 'styles', 'attrs'] as const) {
      const sub = mergeRecordSubMapThreeWay(
        bOp?.[mapKey] as Record<string, string> | undefined,
        cOp[mapKey] as Record<string, string> | undefined,
        iOp[mapKey] as Record<string, string> | undefined
      );
      if (sub.merged) combined[mapKey] = sub.merged;
      if (sub.appliedCurrent) opsAppliedCur = true;
      if (sub.appliedIncoming) opsAppliedInc = true;
      if (sub.hasConflict) opsConflict = true;
    }
    const hasCombinedPayload =
      combined.text !== undefined ||
      combined.textSegments !== undefined ||
      combined.styles !== undefined ||
      combined.attrs !== undefined ||
      Boolean(combined.outerHtml) ||
      Boolean(combined.removed);
    if (hasCombinedPayload) {
      mergedOps.push(combined);
    }
  }

  const removedDynPrefixes = mergedOps
    .filter((op) => Boolean(op.removed) && typeof op.id === 'string' && op.id.startsWith('od-dyn:'))
    .map((op) => `${op.id as string}/`);
  const cleanedMergedOps =
    removedDynPrefixes.length > 0
      ? mergedOps.filter(
          (op) =>
            typeof op.id !== 'string' ||
            !removedDynPrefixes.some((prefix) => (op.id as string).startsWith(prefix))
        )
      : mergedOps;

  let finalHtml = bodyCore.merged;
  if (cleanedMergedOps.length > 0) {
    const jsonLines = cleanedMergedOps.map((op) => safeDirectEditOpJsonLine(op)).join(',\n');
    const opsBlock = [
      '/*__OD_OPS_START__*/',
      `var __OD_DIRECT_EDIT_OPS__ = [\n${jsonLines}\n];`,
      '/*__OD_OPS_END__*/',
    ].join('\n');
    const nextScriptTag = templateScript.replace(DIRECT_EDITS_OPS_BLOCK_RE, () => opsBlock);
    const closeBodyIdx = finalHtml.toLowerCase().lastIndexOf('</body>');
    if (closeBodyIdx >= 0) {
      finalHtml = `${finalHtml.slice(0, closeBodyIdx)}${nextScriptTag}${finalHtml.slice(closeBodyIdx)}`;
    } else {
      finalHtml = `${finalHtml}${nextScriptTag}`;
    }
  }

  const hasConflict = bodyCore.hasConflict || opsConflict;
  const appliedCurrent = bodyCore.appliedCurrent || opsAppliedCur;
  const appliedIncoming = bodyCore.appliedIncoming || opsAppliedInc;
  return {
    merged: finalHtml,
    hasConflict,
    combinedBothSides: !hasConflict && appliedCurrent && appliedIncoming,
  };
}

function threeWayMergeTextCore(
  base: string,
  current: string,
  incoming: string
): ThreeWayCoreResult {
  if (incoming === current) {
    return {
      merged: current,
      hasConflict: false,
      combinedBothSides: false,
      appliedCurrent: false,
      appliedIncoming: false,
    };
  }
  if (current === base) {
    return {
      merged: incoming,
      hasConflict: false,
      combinedBothSides: false,
      appliedCurrent: false,
      appliedIncoming: true,
    };
  }
  if (incoming === base) {
    return {
      merged: current,
      hasConflict: false,
      combinedBothSides: false,
      appliedCurrent: true,
      appliedIncoming: false,
    };
  }

  const baseLines = splitLinesPreserve(base);
  const currentLines = splitLinesPreserve(current);
  const incomingLines = splitLinesPreserve(incoming);

  const curHunks = computeLineDiffHunks(baseLines, currentLines);
  const incHunks = computeLineDiffHunks(baseLines, incomingLines);

  if (curHunks.length === 0) {
    return {
      merged: incoming,
      hasConflict: false,
      combinedBothSides: false,
      appliedCurrent: false,
      appliedIncoming: incHunks.length > 0,
    };
  }
  if (incHunks.length === 0) {
    return {
      merged: current,
      hasConflict: false,
      combinedBothSides: false,
      appliedCurrent: curHunks.length > 0,
      appliedIncoming: false,
    };
  }

  const out: string[] = [];
  let cursor = 0;
  let ci = 0;
  let ii = 0;
  let hasConflict = false;
  let appliedCurrent = false;
  let appliedIncoming = false;

  const hunksOverlap = (a: TextHunk, b: TextHunk): boolean => {
    // Pure insertion at the exact same point counts as overlapping
    if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
      return a.baseStart === b.baseStart;
    }
    if (a.baseStart === a.baseEnd) {
      return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
    }
    if (b.baseStart === b.baseEnd) {
      return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
    }
    return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
  };

  while (ci < curHunks.length || ii < incHunks.length) {
    const ch = ci < curHunks.length ? curHunks[ci] : null;
    const ih = ii < incHunks.length ? incHunks[ii] : null;

    if (ch && (!ih || (ch.baseEnd <= ih.baseStart && !hunksOverlap(ch, ih)))) {
      while (cursor < ch.baseStart) {
        out.push(baseLines[cursor++]);
      }
      out.push(...ch.lines);
      cursor = ch.baseEnd;
      ci += 1;
      appliedCurrent = true;
      continue;
    }

    if (ih && (!ch || (ih.baseEnd <= ch.baseStart && !hunksOverlap(ch, ih)))) {
      while (cursor < ih.baseStart) {
        out.push(baseLines[cursor++]);
      }
      out.push(...ih.lines);
      cursor = ih.baseEnd;
      ii += 1;
      appliedIncoming = true;
      continue;
    }

    // Overlapping hunks: absorb the entire transitively overlapping cluster
    const clusterStart = Math.min(ch!.baseStart, ih!.baseStart);
    let clusterEnd = Math.max(ch!.baseEnd, ih!.baseEnd);
    const curCluster: TextHunk[] = [ch!];
    const incCluster: TextHunk[] = [ih!];
    ci += 1;
    ii += 1;

    let expanded = true;
    while (expanded) {
      expanded = false;
      while (ci < curHunks.length && curHunks[ci].baseStart <= clusterEnd) {
        curCluster.push(curHunks[ci]);
        clusterEnd = Math.max(clusterEnd, curHunks[ci].baseEnd);
        ci += 1;
        expanded = true;
      }
      while (ii < incHunks.length && incHunks[ii].baseStart <= clusterEnd) {
        incCluster.push(incHunks[ii]);
        clusterEnd = Math.max(clusterEnd, incHunks[ii].baseEnd);
        ii += 1;
        expanded = true;
      }
    }

    while (cursor < clusterStart) {
      out.push(baseLines[cursor++]);
    }

    // Reconstruct both sides over [clusterStart, clusterEnd)
    const materializeCluster = (cluster: TextHunk[]): string[] => {
      const res: string[] = [];
      let pos = clusterStart;
      for (const h of cluster) {
        while (pos < h.baseStart) {
          res.push(baseLines[pos++]);
        }
        res.push(...h.lines);
        pos = h.baseEnd;
      }
      while (pos < clusterEnd) {
        res.push(baseLines[pos++]);
      }
      return res;
    };

    const curBlock = materializeCluster(curCluster);
    const incBlock = materializeCluster(incCluster);

    if (linesEqual(curBlock, incBlock)) {
      // Convergent identical change on both sides — zero conflict!
      out.push(...incBlock);
      appliedCurrent = true;
      appliedIncoming = true;
    } else {
      // True overlapping conflict — keep incoming cleanly (never inject invalid `<<<<<<<` markers into HTML!)
      // and flag `hasConflict` so caller archives `current` into Version History automatically.
      hasConflict = true;
      out.push(...incBlock);
      appliedIncoming = true;
    }
    cursor = clusterEnd;
  }

  while (cursor < baseLines.length) {
    out.push(baseLines[cursor++]);
  }

  return {
    merged: out.join('\n'),
    hasConflict,
    combinedBothSides: !hasConflict && appliedCurrent && appliedIncoming,
    appliedCurrent,
    appliedIncoming,
  };
}

// ============================================================================
// Field-Level / Card-Level Three-Way Merge for Stage 1 ProductGraph
// ============================================================================

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function mergeTensionCardsThreeWay(
  baseCards: TensionCard[],
  currentCards: TensionCard[],
  incomingCards: TensionCard[]
): TensionCard[] {
  const baseMap = new Map(baseCards.map((c) => [c.id, c]));
  const currentMap = new Map(currentCards.map((c) => [c.id, c]));
  const incomingMap = new Map(incomingCards.map((c) => [c.id, c]));

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const c of incomingCards) {
    if (!seen.has(c.id)) {
      seen.add(c.id);
      orderedIds.push(c.id);
    }
  }
  for (const c of currentCards) {
    if (!seen.has(c.id) && !baseMap.has(c.id)) {
      // Newly added on server concurrently
      seen.add(c.id);
      orderedIds.push(c.id);
    }
  }

  const merged: TensionCard[] = [];
  for (const id of orderedIds) {
    const baseC = baseMap.get(id);
    const curC = currentMap.get(id);
    const incC = incomingMap.get(id);
    if (!incC && curC) {
      merged.push(curC);
      continue;
    }
    if (incC && !curC) {
      merged.push(incC);
      continue;
    }
    if (incC && curC) {
      if (!baseC) {
        merged.push(incC);
        continue;
      }
      const incChanged = !jsonEqual(incC, baseC);
      const curChanged = !jsonEqual(curC, baseC);
      if (incChanged && !curChanged) {
        merged.push(incC);
      } else if (!incChanged && curChanged) {
        merged.push(curC);
      } else if (incChanged && curChanged) {
        merged.push({
          ...curC,
          title: incC.title !== baseC.title ? incC.title : curC.title,
          tagline: incC.tagline !== baseC.tagline ? incC.tagline : curC.tagline,
          persona: incC.persona !== baseC.persona ? incC.persona : curC.persona,
          differentiator:
            incC.differentiator !== baseC.differentiator
              ? incC.differentiator
              : curC.differentiator,
          accentHint: incC.accentHint !== baseC.accentHint ? incC.accentHint : curC.accentHint,
          recommendedDesignSystem:
            incC.recommendedDesignSystem !== baseC.recommendedDesignSystem
              ? incC.recommendedDesignSystem
              : curC.recommendedDesignSystem,
        });
      } else {
        merged.push(curC);
      }
    }
  }
  return merged;
}

function mergeSurfacesThreeWay(
  baseSurfaces: GenUIDecisionSurface[],
  currentSurfaces: GenUIDecisionSurface[],
  incomingSurfaces: GenUIDecisionSurface[]
): GenUIDecisionSurface[] {
  const baseMap = new Map(baseSurfaces.map((s) => [s.id, s]));
  const curMap = new Map(currentSurfaces.map((s) => [s.id, s]));
  const incMap = new Map(incomingSurfaces.map((s) => [s.id, s]));

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const s of incomingSurfaces) {
    if (!seen.has(s.id)) {
      seen.add(s.id);
      ids.push(s.id);
    }
  }
  for (const s of currentSurfaces) {
    if (!seen.has(s.id) && !baseMap.has(s.id)) {
      seen.add(s.id);
      ids.push(s.id);
    }
  }

  const out: GenUIDecisionSurface[] = [];
  for (const id of ids) {
    const baseS = baseMap.get(id);
    const curS = curMap.get(id);
    const incS = incMap.get(id);
    if (!incS && curS) {
      if (baseS && jsonEqual(curS, baseS)) {
        // Explicitly deleted by incoming while untouched on server
        continue;
      }
      out.push(curS);
      continue;
    }
    if (incS && !curS) {
      if (baseS && jsonEqual(incS, baseS)) {
        // Explicitly deleted on server while untouched by incoming
        continue;
      }
      out.push(incS);
      continue;
    }
    if (incS && curS) {
      if (!baseS) {
        out.push(incS);
        continue;
      }
      const incChanged = !jsonEqual(incS, baseS);
      const curChanged = !jsonEqual(curS, baseS);
      if (!incChanged) {
        out.push(curS);
        continue;
      }
      if (!curChanged) {
        out.push(incS);
        continue;
      }
      // Merge options by option id so concurrent adds/edits/deletes to different scope options survive
      const baseOptMap = new Map(baseS.options.map((o) => [o.id, o]));
      const curOptMap = new Map(curS.options.map((o) => [o.id, o]));
      const incOptMap = new Map(incS.options.map((o) => [o.id, o]));
      const optIds: string[] = [];
      const seenOpt = new Set<string>();
      for (const o of incS.options) {
        if (!seenOpt.has(o.id)) {
          seenOpt.add(o.id);
          optIds.push(o.id);
        }
      }
      for (const o of curS.options) {
        if (!seenOpt.has(o.id)) {
          seenOpt.add(o.id);
          optIds.push(o.id);
        }
      }
      const mergedOptions = optIds
        .map((oid): GenUIDecisionOption | undefined => {
          const bo = baseOptMap.get(oid);
          const co = curOptMap.get(oid);
          const io = incOptMap.get(oid);
          if (!io) {
            if (!co) return undefined;
            if (!bo) return co;
            return !jsonEqual(co, bo) ? co : undefined;
          }
          if (!co) {
            if (!bo) return io;
            return !jsonEqual(io, bo) ? io : undefined;
          }
          if (!bo) return io;
          const incOptChanged = !jsonEqual(io, bo);
          const curOptChanged = !jsonEqual(co, bo);
          if (!incOptChanged) return co;
          if (!curOptChanged) return io;
          const mergedOpt: GenUIDecisionOption = {
            ...co,
            ...io,
            id: oid,
            label: io.label !== bo.label ? io.label : co.label,
          };
          const nextDesc = io.description !== bo.description ? io.description : co.description;
          const nextTag = io.tag !== bo.tag ? io.tag : co.tag;
          if (nextDesc !== undefined) mergedOpt.description = nextDesc;
          else delete mergedOpt.description;
          if (nextTag !== undefined) mergedOpt.tag = nextTag;
          else delete mergedOpt.tag;
          return mergedOpt;
        })
        .filter((o): o is GenUIDecisionOption => Boolean(o));

      const incResolvedChanged = !jsonEqual(incS.resolvedValue, baseS.resolvedValue);
      const curResolvedChanged = !jsonEqual(curS.resolvedValue, baseS.resolvedValue);
      let mergedResolved = incResolvedChanged ? incS.resolvedValue : curS.resolvedValue;
      if (incResolvedChanged && curResolvedChanged && incS.kind === 'multi-choice') {
        // Combine multi-choice toggles cleanly relative to base
        const baseSet = new Set(baseS.resolvedValue || baseS.defaultSelected || []);
        const curSet = new Set(curS.resolvedValue || []);
        const incSet = new Set(incS.resolvedValue || []);
        const validOptIds = new Set(mergedOptions.map((o) => o.id));
        const finalSet = new Set<string>();
        for (const oid of validOptIds) {
          const inBase = baseSet.has(oid);
          const inCur = curSet.has(oid);
          const inInc = incSet.has(oid);
          if (inInc !== inBase) {
            if (inInc) finalSet.add(oid);
          } else if (inCur !== inBase) {
            if (inCur) finalSet.add(oid);
          } else if (inBase) {
            finalSet.add(oid);
          }
        }
        mergedResolved = Array.from(finalSet);
      }

      const mergedDescription =
        incS.description !== baseS.description ? incS.description : curS.description;
      const mergedDefaultSelected = !jsonEqual(incS.defaultSelected, baseS.defaultSelected)
        ? incS.defaultSelected
        : curS.defaultSelected;
      const mergedSurface: GenUIDecisionSurface = {
        ...curS,
        title: incS.title !== baseS.title ? incS.title : curS.title,
        options: mergedOptions,
      };
      if (mergedDescription !== undefined) {
        mergedSurface.description = mergedDescription;
      } else {
        delete mergedSurface.description;
      }
      if (mergedDefaultSelected !== undefined) {
        mergedSurface.defaultSelected = mergedDefaultSelected;
      } else {
        delete mergedSurface.defaultSelected;
      }
      if (mergedResolved !== undefined) {
        mergedSurface.resolvedValue = mergedResolved;
      } else {
        delete mergedSurface.resolvedValue;
      }
      out.push(mergedSurface);
    }
  }
  return out;
}

/**
 * Merges `ProductGraph` field-by-field relative to `baseGraph` so two users simultaneously
 * editing different Idea fields (e.g., User A edits Brief while User B toggles Scope or picks
 * a Design System / edits Direction Card #2) NEVER clobber each other, and intentional resets
 * of optional fields (`tweaks.accentColor`, `tweaks.radiusPx`, `designSystemLocked`,
 * `wireframeConfig`, `prototypeConfig`) persist cleanly without resurrecting stale values.
 */
export function mergeProductGraphThreeWay(
  baseGraph: Partial<ProductGraph> | undefined,
  currentGraph: ProductGraph,
  incomingGraph: ProductGraph
): ProductGraph {
  const normOptStr = (raw: unknown): string | undefined =>
    typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  const sanitizeFastPathGraph = (graph: ProductGraph): ProductGraph => {
    const cleanTw = { ...graph.tweaks };
    const cleanAccent = normOptStr(cleanTw.accentColor);
    if (cleanAccent) cleanTw.accentColor = cleanAccent;
    else delete cleanTw.accentColor;
    if (cleanTw.radiusPx === undefined || cleanTw.radiusPx === null) delete cleanTw.radiusPx;
    const cleanDisp = normOptStr(cleanTw.customFontDisplay);
    if (cleanDisp) cleanTw.customFontDisplay = cleanDisp;
    else delete cleanTw.customFontDisplay;
    const cleanDispUri = normOptStr(cleanTw.customFontDisplayUri);
    if (cleanDispUri) cleanTw.customFontDisplayUri = cleanDispUri;
    else delete cleanTw.customFontDisplayUri;
    const cleanBody = normOptStr(cleanTw.customFontBody);
    if (cleanBody) cleanTw.customFontBody = cleanBody;
    else delete cleanTw.customFontBody;
    const cleanBodyUri = normOptStr(cleanTw.customFontBodyUri);
    if (cleanBodyUri) cleanTw.customFontBodyUri = cleanBodyUri;
    else delete cleanTw.customFontBodyUri;
    if (cleanTw.themePolarity === undefined) delete cleanTw.themePolarity;

    const out: ProductGraph = {
      ...graph,
      tweaks: cleanTw,
    };
    if (out.designSystemLocked === undefined || out.designSystemLocked === null) {
      delete out.designSystemLocked;
    }
    const cleanKit = normOptStr(out.brandKitId);
    if (cleanKit) out.brandKitId = cleanKit;
    else delete out.brandKitId;
    const cleanBound = Array.isArray(out.boundResourceUris)
      ? Array.from(
          new Set(
            out.boundResourceUris
              .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
              .map((u) => u.trim())
          )
        )
      : [];
    if (cleanBound.length > 0) out.boundResourceUris = cleanBound;
    else delete out.boundResourceUris;
    if (out.wireframeConfig === undefined) delete out.wireframeConfig;
    if (out.prototypeConfig === undefined) delete out.prototypeConfig;
    return out;
  };

  if (!baseGraph) return sanitizeFastPathGraph(incomingGraph);
  // Fast path: when server `currentGraph` has no concurrent changes relative to `baseGraph`,
  // incoming supersedes cleanly while stripping cleared optional keys.
  if (areJsonValuesDeepEqual(baseGraph, currentGraph)) {
    return sanitizeFastPathGraph(incomingGraph);
  }

  const pickScalar = <K extends keyof ProductGraph>(key: K): ProductGraph[K] => {
    const baseVal = baseGraph[key];
    const curVal = currentGraph[key];
    const incVal = incomingGraph[key];
    const incChanged = !jsonEqual(incVal, baseVal);
    const curChanged = !jsonEqual(curVal, baseVal);
    if (incChanged) return incVal;
    if (curChanged) return curVal;
    return incVal;
  };

  // Brief supports 3-way line merge when both users edited different lines
  let mergedBrief = incomingGraph.brief;
  if (typeof baseGraph.brief === 'string' && currentGraph.brief !== baseGraph.brief) {
    mergedBrief = threeWayMergeText(baseGraph.brief, currentGraph.brief, incomingGraph.brief).merged;
  }

  // Tweaks field-by-field merge (deleting cleared optional overrides cleanly)
  const baseTweaks = baseGraph.tweaks;
  const curTweaks = currentGraph.tweaks;
  const incTweaks = incomingGraph.tweaks;
  const mergedTweaks: ProductGraph['tweaks'] = baseTweaks
    ? (() => {
        const baseAccent = normOptStr(baseTweaks.accentColor);
        const curAccent = normOptStr(curTweaks.accentColor);
        const incAccent = normOptStr(incTweaks.accentColor);
        const nextAccent = incAccent !== baseAccent ? incAccent : curAccent;
        const nextRadius =
          incTweaks.radiusPx !== baseTweaks.radiusPx && incTweaks.radiusPx !== null
            ? incTweaks.radiusPx
            : incTweaks.radiusPx === null
              ? undefined
              : curTweaks.radiusPx;
        const nextDensity =
          incTweaks.densityScale !== baseTweaks.densityScale
            ? incTweaks.densityScale
            : curTweaks.densityScale;
        const nextFontMood =
          incTweaks.fontMood !== baseTweaks.fontMood ? incTweaks.fontMood : curTweaks.fontMood;
        const baseDisplay = normOptStr(baseTweaks.customFontDisplay);
        const baseDisplayUri = normOptStr(baseTweaks.customFontDisplayUri);
        const curDisplay = normOptStr(curTweaks.customFontDisplay);
        const curDisplayUri = normOptStr(curTweaks.customFontDisplayUri);
        const incDisplay = normOptStr(incTweaks.customFontDisplay);
        const incDisplayUri = normOptStr(incTweaks.customFontDisplayUri);
        const incDisplayFontChanged =
          incDisplay !== baseDisplay || incDisplayUri !== baseDisplayUri;
        const nextCustomFontDisplay = incDisplayFontChanged ? incDisplay : curDisplay;
        const nextCustomFontDisplayUri = incDisplayFontChanged ? incDisplayUri : curDisplayUri;
        const baseBody = normOptStr(baseTweaks.customFontBody);
        const baseBodyUri = normOptStr(baseTweaks.customFontBodyUri);
        const curBody = normOptStr(curTweaks.customFontBody);
        const curBodyUri = normOptStr(curTweaks.customFontBodyUri);
        const incBody = normOptStr(incTweaks.customFontBody);
        const incBodyUri = normOptStr(incTweaks.customFontBodyUri);
        const incBodyFontChanged = incBody !== baseBody || incBodyUri !== baseBodyUri;
        const nextCustomFontBody = incBodyFontChanged ? incBody : curBody;
        const nextCustomFontBodyUri = incBodyFontChanged ? incBodyUri : curBodyUri;
        const incPolChanged = incTweaks.themePolarity !== baseTweaks.themePolarity;
        const incDarkChanged = incTweaks.darkMode !== baseTweaks.darkMode;
        let nextPolarity: ProductGraph['tweaks']['themePolarity'];
        let nextDarkMode: boolean;
        if (incPolChanged) {
          nextPolarity = incTweaks.themePolarity;
          nextDarkMode =
            nextPolarity !== undefined ? nextPolarity === 'dark' : Boolean(incTweaks.darkMode);
        } else if (incDarkChanged) {
          nextDarkMode = incTweaks.darkMode;
          nextPolarity = nextDarkMode
            ? 'dark'
            : curTweaks.themePolarity === 'dark'
              ? 'auto'
              : curTweaks.themePolarity;
        } else {
          nextPolarity = curTweaks.themePolarity;
          nextDarkMode =
            nextPolarity !== undefined ? nextPolarity === 'dark' : Boolean(curTweaks.darkMode);
        }
        const outTw: ProductGraph['tweaks'] = {
          ...curTweaks,
          ...incTweaks,
          densityScale: nextDensity,
          fontMood: nextFontMood,
          darkMode: nextDarkMode,
        };
        if (nextAccent !== undefined) outTw.accentColor = nextAccent;
        else delete outTw.accentColor;
        if (nextRadius !== undefined && nextRadius !== null) outTw.radiusPx = nextRadius;
        else delete outTw.radiusPx;
        if (nextCustomFontDisplay !== undefined) outTw.customFontDisplay = nextCustomFontDisplay;
        else delete outTw.customFontDisplay;
        if (nextCustomFontDisplayUri !== undefined) {
          outTw.customFontDisplayUri = nextCustomFontDisplayUri;
        } else {
          delete outTw.customFontDisplayUri;
        }
        if (nextCustomFontBody !== undefined) outTw.customFontBody = nextCustomFontBody;
        else delete outTw.customFontBody;
        if (nextCustomFontBodyUri !== undefined) {
          outTw.customFontBodyUri = nextCustomFontBodyUri;
        } else {
          delete outTw.customFontBodyUri;
        }
        if (nextPolarity !== undefined) outTw.themePolarity = nextPolarity;
        else delete outTw.themePolarity;
        return outTw;
      })()
    : (() => {
        const outTw = { ...incTweaks };
        const cleanAccent = normOptStr(outTw.accentColor);
        if (cleanAccent) outTw.accentColor = cleanAccent;
        else delete outTw.accentColor;
        if (outTw.radiusPx === undefined || outTw.radiusPx === null) delete outTw.radiusPx;
        const cleanDisp = normOptStr(outTw.customFontDisplay);
        if (cleanDisp) outTw.customFontDisplay = cleanDisp;
        else delete outTw.customFontDisplay;
        const cleanDispUri = normOptStr(outTw.customFontDisplayUri);
        if (cleanDispUri) outTw.customFontDisplayUri = cleanDispUri;
        else delete outTw.customFontDisplayUri;
        const cleanBody = normOptStr(outTw.customFontBody);
        if (cleanBody) outTw.customFontBody = cleanBody;
        else delete outTw.customFontBody;
        const cleanBodyUri = normOptStr(outTw.customFontBodyUri);
        if (cleanBodyUri) outTw.customFontBodyUri = cleanBodyUri;
        else delete outTw.customFontBodyUri;
        if (outTw.themePolarity === undefined) delete outTw.themePolarity;
        return outTw;
      })();

  // WireframeConfig field-by-field 3-way merge (`device` & `layout`)
  const mergedWireframeConfig = ((): ProductGraph['wireframeConfig'] => {
    const baseWf = baseGraph.wireframeConfig;
    const curWf = currentGraph.wireframeConfig;
    const incWf = incomingGraph.wireframeConfig;
    const incChanged = !jsonEqual(incWf, baseWf);
    const curChanged = !jsonEqual(curWf, baseWf);
    if (!incChanged) return curWf;
    if (!curChanged) return incWf;
    if (!incWf) return undefined;
    if (!curWf) return incWf;
    const nextDevice = incWf.device !== baseWf?.device ? incWf.device : curWf.device;
    const nextLayout = incWf.layout !== baseWf?.layout ? incWf.layout : curWf.layout;
    const outWf: NonNullable<ProductGraph['wireframeConfig']> = {};
    if (nextDevice !== undefined) outWf.device = nextDevice;
    if (nextLayout !== undefined) outWf.layout = nextLayout;
    return outWf;
  })();

  // PrototypeConfig field-by-field 3-way merge (`architecture`, `entryFilePath`, `allowExternalAssets`)
  const mergedPrototypeConfig = ((): ProductGraph['prototypeConfig'] => {
    const baseCfg = baseGraph.prototypeConfig;
    const curCfg = currentGraph.prototypeConfig;
    const incCfg = incomingGraph.prototypeConfig;
    const incChanged = !jsonEqual(incCfg, baseCfg);
    const curChanged = !jsonEqual(curCfg, baseCfg);
    if (!incChanged) return curCfg;
    if (!curChanged) return incCfg;
    if (!incCfg) return undefined;
    if (!curCfg) return incCfg;
    const baseArch = normalizePrototypeArchitecture(baseCfg?.architecture);
    const incArch = normalizePrototypeArchitecture(incCfg.architecture);
    const curArch = normalizePrototypeArchitecture(curCfg.architecture);
    const nextArch = incArch !== baseArch ? incArch : curArch;
    const nextEntry =
      incCfg.entryFilePath !== baseCfg?.entryFilePath
        ? incCfg.entryFilePath
        : curCfg.entryFilePath;
    const nextAllowExt =
      incCfg.allowExternalAssets !== baseCfg?.allowExternalAssets
        ? incCfg.allowExternalAssets
        : curCfg.allowExternalAssets;
    return {
      architecture: nextArch,
      ...(nextEntry ? { entryFilePath: nextEntry } : {}),
      ...(typeof nextAllowExt === 'boolean' ? { allowExternalAssets: nextAllowExt } : {}),
    };
  })();

  const mergedTensionCards = Array.isArray(baseGraph.tensionCards)
    ? mergeTensionCardsThreeWay(
        baseGraph.tensionCards,
        currentGraph.tensionCards || [],
        incomingGraph.tensionCards || []
      )
    : incomingGraph.tensionCards;

  const mergedSurfaces = Array.isArray(baseGraph.genuiSurfaces)
    ? mergeSurfacesThreeWay(
        baseGraph.genuiSurfaces,
        currentGraph.genuiSurfaces || [],
        incomingGraph.genuiSurfaces || []
      )
    : incomingGraph.genuiSurfaces;

  const mergedScreens = ((): ScreenSpec[] => {
    const baseScreens = baseGraph.screens;
    const curScreens = currentGraph.screens || [];
    const incScreens = incomingGraph.screens || [];
    if (!Array.isArray(baseScreens)) return incScreens;
    const incChanged = !jsonEqual(incScreens, baseScreens);
    const curChanged = !jsonEqual(curScreens, baseScreens);
    if (!incChanged) return curScreens;
    if (!curChanged) return incScreens;

    const baseByFp = new Map(baseScreens.map((s) => [s.filePath, s]));
    const curByFp = new Map(curScreens.map((s) => [s.filePath, s]));
    const incByFp = new Map(incScreens.map((s) => [s.filePath, s]));
    const incOrder = incScreens.map((s) => s.filePath);
    const baseOrder = baseScreens.map((s) => s.filePath);
    const incOrderChanged = !jsonEqual(
      incOrder.filter((fp) => baseByFp.has(fp)),
      baseOrder.filter((fp) => incByFp.has(fp))
    );
    const primaryOrder = incOrderChanged ? incScreens : curScreens;
    const secondaryOrder = incOrderChanged ? curScreens : incScreens;
    const orderedPaths: string[] = [];
    const seenFp = new Set<string>();
    for (const s of primaryOrder) {
      if (!seenFp.has(s.filePath)) {
        seenFp.add(s.filePath);
        orderedPaths.push(s.filePath);
      }
    }
    for (const s of secondaryOrder) {
      if (!seenFp.has(s.filePath)) {
        seenFp.add(s.filePath);
        orderedPaths.push(s.filePath);
      }
    }

    const outScreens: ScreenSpec[] = [];
    for (const fp of orderedPaths) {
      const bs = baseByFp.get(fp);
      const cs = curByFp.get(fp);
      const is = incByFp.get(fp);
      if (!is) {
        if (!cs) continue;
        if (!bs || !jsonEqual(cs, bs)) outScreens.push(cs);
        continue;
      }
      if (!cs) {
        if (!bs || !jsonEqual(is, bs)) outScreens.push(is);
        continue;
      }
      if (!bs) {
        outScreens.push(is);
        continue;
      }
      outScreens.push({
        ...cs,
        ...is,
        id: cs.id || is.id,
        filePath: fp,
        title: is.title !== bs.title ? is.title : cs.title,
        route: is.route !== bs.route ? is.route : cs.route,
        purpose: is.purpose !== bs.purpose ? is.purpose : cs.purpose,
      });
    }
    return outScreens.map((s, idx) => ({
      ...s,
      code: String(idx + 1).padStart(2, '0'),
    }));
  })();

  const mergedDesignSystemLocked = pickScalar('designSystemLocked');

  const normalizeKitId = (raw: unknown): string | undefined =>
    typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  const baseBrandKitId = normalizeKitId(baseGraph.brandKitId);
  const curBrandKitId = normalizeKitId(currentGraph.brandKitId);
  const incBrandKitId = normalizeKitId(incomingGraph.brandKitId);
  const mergedBrandKitId =
    incBrandKitId !== baseBrandKitId
      ? incBrandKitId
      : curBrandKitId !== baseBrandKitId
        ? curBrandKitId
        : incBrandKitId;

  const normalizeBoundUris = (raw: unknown): string[] =>
    Array.isArray(raw)
      ? Array.from(
          new Set(
            raw
              .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
              .map((u) => u.trim())
          )
        )
      : [];
  const mergedBoundResourceUris = ((): string[] => {
    const baseUris = normalizeBoundUris(baseGraph.boundResourceUris);
    const curUris = normalizeBoundUris(currentGraph.boundResourceUris);
    const incUris = normalizeBoundUris(incomingGraph.boundResourceUris);
    const incChanged = !jsonEqual(incUris, baseUris);
    const curChanged = !jsonEqual(curUris, baseUris);
    if (!incChanged) return curUris;
    if (!curChanged) return incUris;
    const baseSet = new Set(baseUris);
    const incSet = new Set(incUris);
    const removedByInc = new Set(baseUris.filter((u) => !incSet.has(u)));
    const addedByInc = incUris.filter((u) => !baseSet.has(u));
    const combined = curUris.filter((u) => !removedByInc.has(u));
    for (const u of addedByInc) {
      if (!combined.includes(u)) combined.push(u);
    }
    return combined;
  })();

  const outGraph: ProductGraph = {
    ...currentGraph,
    ...incomingGraph,
    brief: mergedBrief,
    activeTensionId: pickScalar('activeTensionId'),
    designSystemSlug: pickScalar('designSystemSlug'),
    wireframeTemplateSlug: pickScalar('wireframeTemplateSlug'),
    prototypeTemplateSlug: pickScalar('prototypeTemplateSlug'),
    tweaks: mergedTweaks,
    tensionCards: mergedTensionCards,
    genuiSurfaces: mergedSurfaces,
    screens: mergedScreens,
  };
  if (mergedDesignSystemLocked !== undefined) {
    outGraph.designSystemLocked = mergedDesignSystemLocked;
  } else {
    delete outGraph.designSystemLocked;
  }
  if (mergedBrandKitId !== undefined) {
    outGraph.brandKitId = mergedBrandKitId;
  } else {
    delete outGraph.brandKitId;
  }
  if (mergedBoundResourceUris.length > 0) {
    outGraph.boundResourceUris = mergedBoundResourceUris;
  } else {
    delete outGraph.boundResourceUris;
  }
  if (mergedWireframeConfig !== undefined) {
    outGraph.wireframeConfig = mergedWireframeConfig;
  } else {
    delete outGraph.wireframeConfig;
  }
  if (mergedPrototypeConfig !== undefined) {
    outGraph.prototypeConfig = mergedPrototypeConfig;
  } else {
    delete outGraph.prototypeConfig;
  }
  return outGraph;
}
