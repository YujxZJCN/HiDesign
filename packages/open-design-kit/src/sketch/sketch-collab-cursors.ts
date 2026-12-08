export interface SketchRemotePointerState {
  kind: 'sketch';
  x: number;
  y: number;
  tool: 'pointer' | 'laser';
  button: 'up' | 'down';
}

export interface SketchRemoteCursorRecord {
  clientId: string;
  userId: string;
  userName: string;
  color: { background: string; stroke: string };
  stage?: string;
  cursor?:
    | SketchRemotePointerState
    | {
        kind: string;
      }
    | null;
  selectedElementIds?: Record<string, true>;
  updatedAt?: number;
}

export interface SketchCollabCursorStore {
  getSnapshot: () => ReadonlyMap<string, SketchRemoteCursorRecord>;
  subscribe: (listener: (changedClientId?: string) => void) => () => void;
}

export interface SketchCollaboratorSyncPeer {
  clientId: string;
  userId: string;
  userName: string;
  avatarUrl?: string;
  color: { background: string; stroke: string };
  pointer?: { x: number; y: number; tool: 'pointer' | 'laser' };
  button?: 'up' | 'down';
  selectedElementIds?: Record<string, true>;
  updatedAt?: number;
}

export const SKETCH_REMOTE_SELECTION_STALE_MS = 90_000;

export interface SketchCollaboratorSyncFilterOptions {
  now?: number;
  staleSelectionMs?: number;
  existingElementIds?: ReadonlySet<string> | null;
}

export interface SketchCursorViewportTransform {
  scrollX: number;
  scrollY: number;
  zoom: number;
  width: number;
  height: number;
}

export interface ProjectedSketchCursor {
  x: number;
  y: number;
  outOfBounds: boolean;
}

const CURSOR_WIDTH_PX = 12;
const CURSOR_HEIGHT_PX = 16;

/**
 * Projects a remote collaborator's scene-space pointer into `.excalidraw-container` local CSS
 * pixels, clamping out-of-viewport pointers to the edges just like Excalidraw's native
 * `renderRemoteCursors` (without forcing 2D Canvas CoreText `measureText`/`fillText` every frame).
 */
export function projectSketchCursorToViewport(
  pointer: { x: number; y: number },
  viewport: SketchCursorViewportTransform
): ProjectedSketchCursor | null {
  if (
    !Number.isFinite(pointer.x) ||
    !Number.isFinite(pointer.y) ||
    !Number.isFinite(viewport.scrollX) ||
    !Number.isFinite(viewport.scrollY) ||
    !Number.isFinite(viewport.zoom) ||
    viewport.zoom <= 0 ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null;
  }

  const rawX = (pointer.x + viewport.scrollX) * viewport.zoom;
  const rawY = (pointer.y + viewport.scrollY) * viewport.zoom;
  const maxX = Math.max(0, viewport.width - CURSOR_WIDTH_PX);
  const maxY = Math.max(0, viewport.height - CURSOR_HEIGHT_PX);
  const outOfBounds = rawX < 0 || rawX > maxX || rawY < 0 || rawY > maxY;
  const x = Math.max(0, Math.min(maxX, rawX));
  const y = Math.max(0, Math.min(maxY, rawY));
  return { x, y, outOfBounds };
}

export function areSelectedElementIdsEqual(
  a?: Record<string, true> | null,
  b?: Record<string, true> | null
): boolean {
  if (a === b) return true;
  if (!a || !b) {
    const nonEmpty = a || b;
    if (!nonEmpty) return true;
    for (const key in nonEmpty) {
      if (Object.prototype.hasOwnProperty.call(nonEmpty, key) && nonEmpty[key]) {
        return false;
      }
    }
    return true;
  }
  let countA = 0;
  for (const key in a) {
    if (Object.prototype.hasOwnProperty.call(a, key) && a[key]) {
      countA += 1;
      if (!b[key]) return false;
    }
  }
  let countB = 0;
  for (const key in b) {
    if (Object.prototype.hasOwnProperty.call(b, key) && b[key]) {
      countB += 1;
    }
  }
  return countA === countB;
}

/**
 * Returns true ONLY when a remote peer actually needs Excalidraw's internal `collaborators` map:
 * either they currently have at least one selected element (for dashed remote selection outlines)
 * or they are actively using the laser pointer tool (for Excalidraw's native `LaserTrails` SVG).
 *
 * Idle peers and normal `tool === 'pointer'` cursors are handled entirely by HiDesign's header
 * presence bar + zero-rerender GPU DOM cursor overlay, keeping Excalidraw's `appState.collaborators`
 * at `size === 0` (exact solo-mode fast path for `LaserTrails`, `InteractiveCanvas`, and `LayerUI`).
 */
export function filterActivePeerSelectedElementIds(
  peer: Pick<SketchCollaboratorSyncPeer, 'selectedElementIds' | 'updatedAt'> | null | undefined,
  options?: SketchCollaboratorSyncFilterOptions
): Record<string, true> | undefined {
  if (!peer?.selectedElementIds) return undefined;
  if (
    typeof options?.now === 'number' &&
    Number.isFinite(options.now) &&
    typeof peer.updatedAt === 'number' &&
    Number.isFinite(peer.updatedAt) &&
    peer.updatedAt > 0
  ) {
    const staleMs =
      typeof options.staleSelectionMs === 'number' &&
      Number.isFinite(options.staleSelectionMs) &&
      options.staleSelectionMs > 0
        ? options.staleSelectionMs
        : SKETCH_REMOTE_SELECTION_STALE_MS;
    if (options.now - peer.updatedAt > staleMs) {
      return undefined;
    }
  }
  const existingIds = options?.existingElementIds ?? null;
  let filtered: Record<string, true> | undefined;
  for (const id in peer.selectedElementIds) {
    if (
      Object.prototype.hasOwnProperty.call(peer.selectedElementIds, id) &&
      peer.selectedElementIds[id] &&
      (!existingIds || existingIds.has(id))
    ) {
      if (!filtered) filtered = {};
      filtered[id] = true;
    }
  }
  return filtered;
}

export function peerNeedsExcalidrawSync(
  peer: SketchCollaboratorSyncPeer | null | undefined,
  options?: SketchCollaboratorSyncFilterOptions
): boolean {
  if (!peer || !peer.clientId) return false;
  if (peer.pointer && peer.pointer.tool === 'laser') return true;
  return Boolean(filterActivePeerSelectedElementIds(peer, options));
}

/**
 * Computes a stable signature for ONLY the collaborator state Excalidraw's own React/Canvas
 * pipeline genuinely needs via `api.updateScene({ collaborators })`:
 *   - Remote `selectedElementIds` (for dashed remote selection borders)
 *   - Active `laser` pointer coordinates & button (for Excalidraw's native `LaserTrails` SVG)
 *   - Associated peer color (used by `renderSelectionBorder` and `LaserTrails`)
 *
 * Idle peers and normal `tool === 'pointer'` coordinates/buttons are deliberately EXCLUDED because
 * they are rendered by HiDesign's presence bar + zero-rerender GPU-composited cursor overlay.
 * This keeps `api.updateScene({ collaborators })` at 0Hz during idle collaboration & normal cursor
 * movement and keeps Excalidraw's internal `collaborators` map empty whenever no peer has an active
 * selection or laser trail.
 */
export function computeExcalidrawCollaboratorSyncKey(
  peers: readonly SketchCollaboratorSyncPeer[],
  options?: SketchCollaboratorSyncFilterOptions
): string {
  if (peers.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < peers.length; i += 1) {
    const peer = peers[i];
    if (!peer || !peer.clientId) continue;
    const activeSelected = filterActivePeerSelectedElementIds(peer, options);
    const selectedKeys = activeSelected ? Object.keys(activeSelected) : [];
    if (selectedKeys.length > 1) selectedKeys.sort();
    const laserPart =
      peer.pointer && peer.pointer.tool === 'laser'
        ? `L:${Math.round(peer.pointer.x * 10)},${Math.round(peer.pointer.y * 10)},${peer.button || 'up'}`
        : '';
    if (selectedKeys.length === 0 && !laserPart) continue;
    parts.push(
      `${peer.clientId}|${peer.color.background}|${peer.color.stroke}|${selectedKeys.join(',')}|${laserPart}`
    );
  }
  return parts.join(';');
}

/**
 * O(|selected|) fast-path signature for a single peer's `collabCursorStore` entry.
 * Allows 20Hz normal `tool === 'pointer'` cursor updates from peers holding a static
 * element selection to bypass `syncExcalidrawCollaborators` (and its O(N) `api.getSceneElements()`
 * Set construction) completely whenever neither selection, laser state, color, nor stage changed.
 */
export function computePeerCursorExcalidrawSignature(
  entry: SketchRemoteCursorRecord | null | undefined,
  now?: number,
  staleSelectionMs = SKETCH_REMOTE_SELECTION_STALE_MS
): string {
  if (!entry || !entry.clientId || entry.stage !== 'sketch') return '';
  const activeSelected = filterActivePeerSelectedElementIds(entry, {
    now,
    staleSelectionMs,
  });
  const selectedKeys = activeSelected ? Object.keys(activeSelected) : [];
  if (selectedKeys.length > 1) selectedKeys.sort();
  const cursor = entry.cursor;
  const laserPart =
    cursor && cursor.kind === 'sketch' && 'tool' in cursor && cursor.tool === 'laser'
      ? `L:${Math.round(cursor.x * 10)},${Math.round(cursor.y * 10)},${cursor.button || 'up'}`
      : '';
  if (selectedKeys.length === 0 && !laserPart) return '';
  return `${entry.color.background}|${entry.color.stroke}|${selectedKeys.join(',')}|${laserPart}`;
}

function areLinearPointsEqual(aPoints: unknown, bPoints: unknown): boolean {
  if (aPoints === bPoints) return true;
  const isArrA = Array.isArray(aPoints);
  const isArrB = Array.isArray(bPoints);
  if (!isArrA && !isArrB) return true;
  if (isArrA !== isArrB) return false;
  const arrA = aPoints as unknown[];
  const arrB = bPoints as unknown[];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i += 1) {
    const pa = arrA[i];
    const pb = arrB[i];
    if (pa === pb) continue;
    if (!Array.isArray(pa) || !Array.isArray(pb) || pa.length !== pb.length) return false;
    for (let j = 0; j < pa.length; j += 1) {
      if (pa[j] !== pb[j]) return false;
    }
  }
  return true;
}

function getBindingTargetId(binding: unknown): string | null {
  if (!binding || typeof binding !== 'object') return null;
  const id = (binding as { elementId?: unknown }).elementId;
  return typeof id === 'string' && id ? id : null;
}

function areBoundElementsRefsEqual(aBound: unknown, bBound: unknown): boolean {
  if (aBound === bBound) return true;
  const arrA = Array.isArray(aBound) ? aBound : null;
  const arrB = Array.isArray(bBound) ? bBound : null;
  const lenA = arrA ? arrA.length : 0;
  const lenB = arrB ? arrB.length : 0;
  if (lenA === 0 && lenB === 0) return true;
  if (!arrA || !arrB || lenA !== lenB) return false;
  for (let i = 0; i < lenA; i += 1) {
    const ia = arrA[i] as { id?: unknown; type?: unknown } | null | undefined;
    const ib = arrB[i] as { id?: unknown; type?: unknown } | null | undefined;
    if (!ia || !ib || ia.id !== ib.id || ia.type !== ib.type) return false;
  }
  return true;
}

/**
 * Checks in O(N) whether Excalidraw `reconcileElements` actually changed any element compared to
 * the canvas's existing element array. Prevents redundant `api.updateScene({ elements })` redraws
 * when a peer's debounced auto-save (`project_sync`) arrives carrying element versions already
 * applied live via WebSocket `sketch_ops`, while still detecting full-element style/size/points
 * reconciliations arriving at the same `(version, versionNonce)` after a `__slim` patch expansion.
 */
export function haveReconciledElementsChanged(
  localElements: readonly unknown[],
  reconciledElements: readonly unknown[]
): boolean {
  if (localElements === reconciledElements) return false;
  if (localElements.length !== reconciledElements.length) return true;
  for (let i = 0; i < localElements.length; i += 1) {
    const a = localElements[i] as Record<string, unknown> | null | undefined;
    const b = reconciledElements[i] as Record<string, unknown> | null | undefined;
    if (a === b) continue;
    if (!a || !b) return true;
    if (
      a.id !== b.id ||
      a.version !== b.version ||
      a.versionNonce !== b.versionNonce ||
      Boolean(a.isDeleted) !== Boolean(b.isDeleted) ||
      a.index !== b.index ||
      a.x !== b.x ||
      a.y !== b.y ||
      a.width !== b.width ||
      a.height !== b.height ||
      a.angle !== b.angle ||
      a.strokeColor !== b.strokeColor ||
      a.backgroundColor !== b.backgroundColor ||
      a.fillStyle !== b.fillStyle ||
      a.strokeWidth !== b.strokeWidth ||
      a.strokeStyle !== b.strokeStyle ||
      a.roughness !== b.roughness ||
      a.opacity !== b.opacity ||
      a.fontSize !== b.fontSize ||
      a.fontFamily !== b.fontFamily ||
      a.text !== b.text ||
      a.originalText !== b.originalText ||
      (a.frameId ?? null) !== (b.frameId ?? null) ||
      (a.containerId ?? null) !== (b.containerId ?? null) ||
      (a.link ?? null) !== (b.link ?? null) ||
      Boolean(a.locked) !== Boolean(b.locked) ||
      getBindingTargetId(a.startBinding) !== getBindingTargetId(b.startBinding) ||
      getBindingTargetId(a.endBinding) !== getBindingTargetId(b.endBinding) ||
      !areBoundElementsRefsEqual(a.boundElements, b.boundElements) ||
      !areLinearPointsEqual(a.points, b.points) ||
      computeNonSlimSketchElementSignature(a) !== computeNonSlimSketchElementSignature(b)
    ) {
      return true;
    }
  }
  return false;
}

function numOr(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function shouldIncomingSketchElementWin(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>
): boolean {
  if (existing === incoming) return false;
  const verA = numOr(existing.version, 0);
  const verB = numOr(incoming.version, 0);
  if (verA !== verB) return verB > verA;

  const hasNonceA = typeof existing.versionNonce === 'number' && Number.isFinite(existing.versionNonce);
  const hasNonceB = typeof incoming.versionNonce === 'number' && Number.isFinite(incoming.versionNonce);
  if (hasNonceA && hasNonceB && existing.versionNonce !== incoming.versionNonce) {
    // Matches Excalidraw `reconcileElements` & `pickWinningSketchElement`: smaller versionNonce wins tie
    return (incoming.versionNonce as number) < (existing.versionNonce as number);
  }
  if (hasNonceA !== hasNonceB) return hasNonceB;

  const updA = numOr(existing.updated, 0);
  const updB = numOr(incoming.updated, 0);
  if (updA !== updB) return updB > updA;

  const delA = Boolean(existing.isDeleted);
  const delB = Boolean(incoming.isDeleted);
  if (delA !== delB) return delB;

  return true;
}

export const SLIM_SKETCH_ELEMENT_PATCH_FLAG = '__slim' as const;

const SLIM_SKETCH_GEOMETRY_KEYS = [
  'x',
  'y',
  'width',
  'height',
  'angle',
  'version',
  'versionNonce',
  'updated',
  'isDeleted',
  'index',
  'points',
  'pressures',
  'scale',
  'lastCommittedPoint',
  'startBinding',
  'endBinding',
  'startArrowhead',
  'endArrowhead',
  'elbowed',
  'fixedSegments',
  'startIsSpecial',
  'endIsSpecial',
  'crop',
  'frameId',
  'boundElements',
  'fontSize',
  'text',
  'originalText',
  'lineHeight',
  'autoResize',
] as const;

const SLIM_SKETCH_GEOMETRY_KEY_SET: ReadonlySet<string> = new Set<string>(
  SLIM_SKETCH_GEOMETRY_KEYS
);

function serializeCanonicalJsonValue(value: unknown, depth = 0): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (depth > 6) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      parts.push(serializeCanonicalJsonValue(value[i], depth + 1));
    }
    return `[${parts.join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined);
  if (keys.length > 1) keys.sort();
  const parts: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    parts.push(`${JSON.stringify(k)}:${serializeCanonicalJsonValue(rec[k], depth + 1)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * Computes a deterministic signature of all defined non-slim properties on an Excalidraw element
 * (`type`, `strokeColor`, `backgroundColor`, `fillStyle`, `strokeWidth`, `strokeStyle`, `roughness`,
 * `opacity`, `roundness`, `fontFamily`, `textAlign`, `verticalAlign`, `containerId`, `groupIds`,
 * `link`, `locked`, `customData`, `fileId`, etc.).
 *
 * Ensures an element whose non-geometry fields changed since its last full broadcast is NEVER sent
 * as a `__slim: true` geometry-only patch, and lets `haveReconciledElementsChanged` detect full
 * style reconciliations arriving at an identical `(version, versionNonce)` clock.
 */
export function computeNonSlimSketchElementSignature(
  element: Record<string, unknown> | null | undefined
): string {
  if (!element || typeof element !== 'object') return '';
  const nonSlimKeys: string[] = [];
  const allKeys = Object.keys(element);
  for (let i = 0; i < allKeys.length; i += 1) {
    const key = allKeys[i];
    if (
      key === 'id' ||
      key === SLIM_SKETCH_ELEMENT_PATCH_FLAG ||
      SLIM_SKETCH_GEOMETRY_KEY_SET.has(key) ||
      element[key] === undefined
    ) {
      continue;
    }
    nonSlimKeys.push(key);
  }
  if (nonSlimKeys.length === 0) return '';
  if (nonSlimKeys.length > 1) nonSlimKeys.sort();
  const parts: string[] = [];
  for (let i = 0; i < nonSlimKeys.length; i += 1) {
    const key = nonSlimKeys[i];
    parts.push(`${key}:${serializeCanonicalJsonValue(element[key])}`);
  }
  return parts.join('|');
}

export function isSlimSketchElementPatch(
  value: unknown
): value is Record<string, unknown> & { [SLIM_SKETCH_ELEMENT_PATCH_FLAG]: true } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)[SLIM_SKETCH_ELEMENT_PATCH_FLAG] === true &&
    typeof (value as Record<string, unknown>).id === 'string' &&
    Boolean((value as Record<string, unknown>).id)
  );
}

export function stripSlimSketchElementPatchFlag(
  patch: Record<string, unknown>
): Record<string, unknown> {
  if (patch[SLIM_SKETCH_ELEMENT_PATCH_FLAG] !== true) {
    return patch;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) {
    if (key === SLIM_SKETCH_ELEMENT_PATCH_FLAG) continue;
    out[key] = patch[key];
  }
  return out;
}

/**
 * Builds a compact mid-gesture geometry delta patch (~150B vs ~1.1KB full Excalidraw element,
 * cutting mid-drag WebSocket `sketch_ops` bandwidth & JSON stringify/parse cost by ~85%) for an
 * element whose full schema was already broadcast to peers. On gesture release, the sender emits
 * a full element reconciliation pass so any late joiner or style field is 100% consistent.
 */
export function buildSlimSketchElementPatch(
  element: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: element.id,
    [SLIM_SKETCH_ELEMENT_PATCH_FLAG]: true,
  };
  for (let i = 0; i < SLIM_SKETCH_GEOMETRY_KEYS.length; i += 1) {
    const key = SLIM_SKETCH_GEOMETRY_KEYS[i];
    if (element[key] !== undefined) {
      out[key] = element[key];
    }
  }
  return out;
}

/**
 * Expands any slim mid-gesture `sketch_ops` patches onto the receiver's local element objects so
 * `hydrateSketchElements` + Excalidraw `reconcileElements` receive complete elements with 100%
 * preserved style fields (maximizing `Scene.replaceAllElements` WeakMap canvas cache hits).
 */
export function expandIncomingSketchElementsAgainstLocal(
  incomingElements: readonly unknown[],
  localElementsById: ReadonlyMap<string, Record<string, unknown>>
): Record<string, unknown>[] {
  const expanded: Record<string, unknown>[] = [];
  for (let i = 0; i < incomingElements.length; i += 1) {
    const raw = incomingElements[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    if (isSlimSketchElementPatch(rec)) {
      const localBase = localElementsById.get(rec.id);
      if (!localBase) {
        continue;
      }
      expanded.push({
        ...localBase,
        ...stripSlimSketchElementPatchFlag(rec),
      });
    } else {
      expanded.push(rec);
    }
  }
  return expanded;
}

/**
 * Merges incoming remote CRDT element deltas into a pending buffer while the local user is in the
 * middle of an active pointer drag/pan gesture, retaining only the CvRDT-winning version per id.
 */
export function mergePendingRemoteSketchElements(
  pendingMap: Map<string, Record<string, unknown>>,
  incomingElements: readonly unknown[]
): number {
  let addedOrUpdated = 0;
  for (let i = 0; i < incomingElements.length; i += 1) {
    const raw = incomingElements[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    const existing = pendingMap.get(rec.id);
    if (!existing) {
      pendingMap.set(rec.id, rec);
      addedOrUpdated += 1;
      continue;
    }
    if (shouldIncomingSketchElementWin(existing, rec)) {
      if (!isSlimSketchElementPatch(existing) && isSlimSketchElementPatch(rec)) {
        pendingMap.set(rec.id, {
          ...existing,
          ...stripSlimSketchElementPatchFlag(rec),
        });
      } else if (isSlimSketchElementPatch(existing) && isSlimSketchElementPatch(rec)) {
        pendingMap.set(rec.id, {
          ...existing,
          ...rec,
          [SLIM_SKETCH_ELEMENT_PATCH_FLAG]: true,
        });
      } else {
        pendingMap.set(rec.id, rec);
      }
      addedOrUpdated += 1;
    } else if (isSlimSketchElementPatch(existing) && !isSlimSketchElementPatch(rec)) {
      // Out-of-order full element arrived with older clock than buffered slim patch:
      // hydrate the slim patch's missing non-geometry style fields from `rec` while keeping newer geometry!
      pendingMap.set(rec.id, {
        ...rec,
        ...stripSlimSketchElementPatchFlag(existing),
      });
      addedOrUpdated += 1;
    }
  }
  return addedOrUpdated;
}

export const SKETCH_WHEEL_SETTLE_MS = 220;
export const SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS = 16;
export const SKETCH_POST_GESTURE_FLUSH_RETRY_MS = 160;

export interface SketchGestureFlushInput {
  now: number;
  lastWheelAt: number;
  pointerDownActive: boolean;
  safariPinchActive: boolean;
  excalidrawInteracting: boolean;
  hasPendingWork: boolean;
  /**
   * True when triggered directly from a capture-phase `pointerup`/`pointercancel` event before
   * Excalidraw's own bubble-phase listener flushes final drag deltas into `onChange`.
   */
  fromGestureEndEvent?: boolean;
  wheelSettleMs?: number;
  minDelayMs?: number;
  retryDelayMs?: number;
}

export function getWheelGestureRemainingMs(
  now: number,
  lastWheelAt: number,
  wheelSettleMs = SKETCH_WHEEL_SETTLE_MS
): number {
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(lastWheelAt) ||
    lastWheelAt <= 0 ||
    !Number.isFinite(wheelSettleMs) ||
    wheelSettleMs <= 0
  ) {
    return 0;
  }
  const elapsed = now - lastWheelAt;
  if (elapsed < 0 || elapsed >= wheelSettleMs) {
    return 0;
  }
  return wheelSettleMs - elapsed;
}

/**
 * Computes how long to defer a post-gesture collaboration flush (outgoing local deltas, buffered
 * remote ops, and Excalidraw collaborator selection/laser sync):
 *   - Returns `null` while an active pointer-down or Safari pinch gesture is still in flight
 *     (zero mid-gesture timer churn; gesture-end will re-arm).
 *   - Returns `null` when nothing is queued and we are not on a capture-phase gesture-end tick.
 *   - When inside the wheel/pinch settle window, schedules cleanly PAST the remaining window
 *     (`wheelRemaining + minDelayMs`) so the timer never fires early and drops deferred syncs.
 *   - When Excalidraw is still interacting on a retry tick, backs off to `retryDelayMs`.
 */
export function computePostGestureFlushDelayMs(input: SketchGestureFlushInput): number | null {
  if (input.pointerDownActive || input.safariPinchActive) {
    return null;
  }
  if (!input.hasPendingWork && !input.fromGestureEndEvent) {
    return null;
  }
  const wheelSettleMs =
    typeof input.wheelSettleMs === 'number' &&
    Number.isFinite(input.wheelSettleMs) &&
    input.wheelSettleMs > 0
      ? input.wheelSettleMs
      : SKETCH_WHEEL_SETTLE_MS;
  const minDelayMs =
    typeof input.minDelayMs === 'number' &&
    Number.isFinite(input.minDelayMs) &&
    input.minDelayMs > 0
      ? input.minDelayMs
      : SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS;
  const retryDelayMs =
    typeof input.retryDelayMs === 'number' &&
    Number.isFinite(input.retryDelayMs) &&
    input.retryDelayMs > 0
      ? input.retryDelayMs
      : SKETCH_POST_GESTURE_FLUSH_RETRY_MS;

  const wheelRemainingMs = getWheelGestureRemainingMs(input.now, input.lastWheelAt, wheelSettleMs);
  if (wheelRemainingMs > 0) {
    return Math.max(minDelayMs, wheelRemainingMs + minDelayMs);
  }
  if (input.excalidrawInteracting) {
    return input.fromGestureEndEvent ? minDelayMs : retryDelayMs;
  }
  return minDelayMs;
}

export interface PostGestureCollabFlushState {
  mounted: boolean;
  lastWheelAt: number;
  pointerDownActive: boolean;
  safariPinchActive: boolean;
  excalidrawInteracting: boolean;
  hasPendingWork: boolean;
}

export interface PostGestureCollabFlushSchedulerOptions {
  readState: () => PostGestureCollabFlushState;
  onFlush: () => void;
  now?: () => number;
  setTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  wheelSettleMs?: number;
  minDelayMs?: number;
  retryDelayMs?: number;
}

export interface PostGestureCollabFlushScheduler {
  schedule: (opts?: { fromGestureEndEvent?: boolean; preserveExisting?: boolean }) => void;
  cancel: () => void;
  hasScheduledTimer: () => boolean;
}

/**
 * Single owner for the post-gesture collaboration flush timer. Unifies `syncExcalidrawCollaborators`
 * deferral, Safari `gestureend`, and `pointerup`/`pointercancel` so deferred collaborator syncs,
 * remote ops, and outgoing local deltas never race over one timer handle or stall past wheel/pinch
 * settle windows.
 */
export function createPostGestureCollabFlushScheduler(
  options: PostGestureCollabFlushSchedulerOptions
): PostGestureCollabFlushScheduler {
  const nowFn = options.now ?? (() => Date.now());
  const setTimerFn = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimerFn = options.clearTimer ?? ((handle) => clearTimeout(handle));
  const wheelSettleMs =
    typeof options.wheelSettleMs === 'number' &&
    Number.isFinite(options.wheelSettleMs) &&
    options.wheelSettleMs > 0
      ? options.wheelSettleMs
      : SKETCH_WHEEL_SETTLE_MS;
  const minDelayMs =
    typeof options.minDelayMs === 'number' &&
    Number.isFinite(options.minDelayMs) &&
    options.minDelayMs > 0
      ? options.minDelayMs
      : SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS;
  const retryDelayMs =
    typeof options.retryDelayMs === 'number' &&
    Number.isFinite(options.retryDelayMs) &&
    options.retryDelayMs > 0
      ? options.retryDelayMs
      : SKETCH_POST_GESTURE_FLUSH_RETRY_MS;

  let timerHandle: ReturnType<typeof setTimeout> | null = null;

  const cancel = () => {
    if (timerHandle !== null) {
      clearTimerFn(timerHandle);
      timerHandle = null;
    }
  };

  const armWithState = (
    state: PostGestureCollabFlushState,
    fromGestureEndEvent: boolean,
    now: number
  ) => {
    cancel();
    if (!state.mounted) return;
    const delayMs = computePostGestureFlushDelayMs({
      now,
      lastWheelAt: state.lastWheelAt,
      pointerDownActive: state.pointerDownActive,
      safariPinchActive: state.safariPinchActive,
      excalidrawInteracting: state.excalidrawInteracting,
      hasPendingWork: state.hasPendingWork,
      fromGestureEndEvent,
      wheelSettleMs,
      minDelayMs,
      retryDelayMs,
    });
    if (delayMs === null) return;
    timerHandle = setTimerFn(() => {
      timerHandle = null;
      const current = options.readState();
      if (!current.mounted) return;
      const fireNow = nowFn();
      const stillGesturing =
        current.pointerDownActive ||
        current.safariPinchActive ||
        current.excalidrawInteracting ||
        getWheelGestureRemainingMs(fireNow, current.lastWheelAt, wheelSettleMs) > 0;
      if (stillGesturing) {
        armWithState(current, false, fireNow);
        return;
      }
      options.onFlush();
    }, delayMs);
  };

  const schedule = (opts?: { fromGestureEndEvent?: boolean; preserveExisting?: boolean }) => {
    if (opts?.preserveExisting && timerHandle !== null) {
      return;
    }
    const state = options.readState();
    armWithState(state, Boolean(opts?.fromGestureEndEvent), nowFn());
  };

  return {
    schedule,
    cancel,
    hasScheduledTimer: () => timerHandle !== null,
  };
}

/**
 * Primary (left, bit 0 = 1) + Auxiliary (middle/wheel, bit 2 = 4) PointerEvent.buttons bitmask.
 * Browser-authoritative: remains non-zero throughout left-drag, Hand pan, Space+drag pan, and
 * middle-click pan (even when Excalidraw leaves `appState.cursorButton === 'up'` during pan),
 * and flips to 0 if the button was released outside the window without firing `blur`.
 */
export const SKETCH_ACTIVE_POINTER_BUTTONS_MASK = 1 | 4;

export function shouldStartSketchPointerGesture(input: {
  button: number;
  targetIsCanvas: boolean;
  targetIsTextArea: boolean;
}): boolean {
  if ((input.button === 0 || input.button === 1) && input.targetIsCanvas) {
    return true;
  }
  if (input.button === 1 && input.targetIsTextArea) {
    return true;
  }
  return false;
}

export function shouldReleasePointerGestureFromButtons(
  pointerDownActive: boolean,
  buttons: number | undefined
): boolean {
  if (!pointerDownActive) return false;
  if (typeof buttons !== 'number' || !Number.isFinite(buttons)) return false;
  return (buttons & SKETCH_ACTIVE_POINTER_BUTTONS_MASK) === 0;
}

/**
 * Multi-touch-safe `lostpointercapture` guard:
 * - For `touch` / `pen`, keeps active fingers intact when physically pressed (`buttons & 5`),
 *   prunes the released `pointerId`, and NEVER ends the gesture while another finger remains in
 *   `activeTouchPointerIds` (preventing premature mid-pinch `schedulePostDragSync(180)`).
 * - For `mouse`, preserves off-window release self-healing only when no touch pointers remain active.
 */
export function handleSketchLostPointerCapture(input: {
  pointerDownActive: boolean;
  activeTouchPointerIds: Set<number>;
  pointerId: number | undefined;
  pointerType: string | undefined;
  buttons: number | undefined;
}): { shouldReleaseGesture: boolean } {
  const isTouchOrPen = input.pointerType === 'touch' || input.pointerType === 'pen';
  if (isTouchOrPen) {
    if (
      typeof input.buttons === 'number' &&
      !shouldReleasePointerGestureFromButtons(true, input.buttons)
    ) {
      return { shouldReleaseGesture: false };
    }
    if (typeof input.pointerId === 'number') {
      input.activeTouchPointerIds.delete(input.pointerId);
    }
    if (input.activeTouchPointerIds.size > 0 || !input.pointerDownActive) {
      return { shouldReleaseGesture: false };
    }
    return { shouldReleaseGesture: true };
  }
  if (!input.pointerDownActive || input.activeTouchPointerIds.size > 0) {
    return { shouldReleaseGesture: false };
  }
  if (
    typeof input.buttons !== 'number' ||
    shouldReleasePointerGestureFromButtons(input.pointerDownActive, input.buttons)
  ) {
    return { shouldReleaseGesture: true };
  }
  return { shouldReleaseGesture: false };
}

export function normalizeOutgoingSketchPointerButton(
  pointerDownActive: boolean,
  payloadButton: 'down' | 'up',
  tool: 'pointer' | 'laser' = 'pointer'
): 'down' | 'up' {
  // Never promote a laser pointer's `'up'` to `'down'` during Space+drag or Middle-mouse pan:
  // real laser strokes already emit `payloadButton === 'down'`, whereas panning with the laser
  // tool selected must not draw phantom remote laser trails on teammates' screens.
  if (tool === 'laser') {
    return payloadButton;
  }
  return pointerDownActive ? 'down' : payloadButton;
}
