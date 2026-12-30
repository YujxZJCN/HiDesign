export interface ExcalidrawSketchScene {
  elements: readonly unknown[];
  appState: Record<string, unknown> | null;
  files: Record<string, unknown>;
}

export interface ParsedSketchWorkspaceDocument {
  version: number;
  scene: ExcalidrawSketchScene;
  format: 'excalidraw' | 'empty';
}

const DEFAULT_SKETCH_VERSION = 1;
const EXCALIDRAW_DOCUMENT_VERSION = 2;
const HIDESIGN_EXCALIDRAW_SOURCE = 'hidesign/sketch';

/** Default Excalidraw active tool when opening/reloading the sketch canvas: Hand (pan) tool. */
export const DEFAULT_SKETCH_ACTIVE_TOOL = {
  type: 'hand',
  customType: null,
  locked: false,
  lastActiveTool: null,
} as const;

export function parseSketchWorkspaceDocument(
  text: string | null,
): ParsedSketchWorkspaceDocument {
  if (!text) return emptyParsedSketchWorkspaceDocument();
  try {
    const parsed: unknown = JSON.parse(text);
    const scene = normalizeExcalidrawSketchScene(parsed, true);
    if (scene) {
      return {
        version: normalizeSketchVersion(isSketchRecord(parsed) ? parsed['version'] : undefined),
        scene,
        format: 'excalidraw',
      };
    }
    return emptyParsedSketchWorkspaceDocument();
  } catch {
    return emptyParsedSketchWorkspaceDocument();
  }
}

function emptyParsedSketchWorkspaceDocument(): ParsedSketchWorkspaceDocument {
  return {
    version: DEFAULT_SKETCH_VERSION,
    scene: emptySketchScene(),
    format: 'empty',
  };
}

function normalizeSketchVersion(value: unknown): number {
  const numeric = readSketchNumber(value);
  if (numeric === null || numeric < DEFAULT_SKETCH_VERSION) return DEFAULT_SKETCH_VERSION;
  return Math.trunc(numeric);
}

export function emptySketchScene(name?: string): ExcalidrawSketchScene {
  return {
    elements: [],
    appState: {
      name: name ?? null,
      viewBackgroundColor: '#ffffff',
      gridSize: null,
    },
    files: {},
  };
}

export function sketchSceneHasContent(scene: ExcalidrawSketchScene | null | undefined): boolean {
  return Boolean(scene?.elements.some((element) => {
    if (!isSketchRecord(element)) return false;
    return element.isDeleted !== true;
  }));
}

export function serializeExcalidrawSketchScene(
  scene: ExcalidrawSketchScene,
  name?: string,
): string {
  const appState = filterStrippedAppStateShallow(scene.appState);
  if (name && typeof appState.name !== 'string') appState.name = name;
  try {
    return JSON.stringify({
      type: 'excalidraw',
      version: EXCALIDRAW_DOCUMENT_VERSION,
      source: HIDESIGN_EXCALIDRAW_SOURCE,
      elements: Array.isArray(scene.elements) ? scene.elements : [],
      appState,
      files: isSketchRecord(scene.files) ? scene.files : {},
    });
  } catch {
    return JSON.stringify(buildExcalidrawSketchDocument(scene, name));
  }
}

export function buildExcalidrawSketchDocument(
  scene: ExcalidrawSketchScene,
  name?: string,
): Record<string, unknown> {
  const appState = sanitizeExcalidrawAppState(scene.appState);
  if (name && typeof appState.name !== 'string') appState.name = name;
  return {
    type: 'excalidraw',
    version: EXCALIDRAW_DOCUMENT_VERSION,
    source: HIDESIGN_EXCALIDRAW_SOURCE,
    elements: cloneJsonArray(scene.elements),
    appState,
    files: cloneJsonRecord(scene.files),
  };
}

function filterStrippedAppStateShallow(
  value: Record<string, unknown> | null,
): Record<string, unknown> {
  if (!value) return {};
  const filtered: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (STRIPPED_EXCALIDRAW_APP_STATE_KEYS.has(key)) continue;
    filtered[key] = value[key];
  }
  return filtered;
}

function normalizeExcalidrawSketchScene(
  value: unknown,
  fromFreshJsonParse = false,
): ExcalidrawSketchScene | null {
  if (!isSketchRecord(value) || !Array.isArray(value.elements)) return null;
  if (fromFreshJsonParse) {
    return {
      elements: value.elements,
      appState: isSketchRecord(value.appState)
        ? filterStrippedAppStateShallow(value.appState)
        : null,
      files: isSketchRecord(value.files) ? value.files : {},
    };
  }
  return {
    elements: cloneJsonArray(value.elements),
    appState: isSketchRecord(value.appState) ? sanitizeExcalidrawAppState(value.appState) : null,
    files: isSketchRecord(value.files) ? cloneJsonRecord(value.files) : {},
  };
}

export const STRIPPED_EXCALIDRAW_APP_STATE_KEYS: ReadonlySet<string> = new Set<string>([
  'activeEmbeddable',
  'activeTool',
  'collaborators',
  'contextMenu',
  'croppingElementId',
  'currentHoveredFontFamily',
  'cursorButton',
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
  // The library is disabled in the sketch editor; never persist or rehydrate an
  // open sidebar so a saved scene cannot re-open the (now hidden) library panel.
  'openSidebar',
  'defaultSidebarDockedPreference',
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
  'theme',
  'toast',
  'userToFollow',
  'width',
]);

/**
 * Returns true while Excalidraw is in the middle of an active continuous pointer gesture
 * (dragging elements, resizing, rotating, cropping, drawing a new/multi-point shape, or
 * dragging a linear element control point). Uses Excalidraw 0.18.x AppState fields alongside
 * legacy fallbacks so heavy scene sanitization/host sync can be deferred until gesture end.
 */
export function isExcalidrawInteracting(
  rawAppState: Record<string, unknown> | null | undefined,
): boolean {
  if (!rawAppState) return false;
  if (
    rawAppState.selectedElementsAreBeingDragged ||
    rawAppState.draggingElement ||
    rawAppState.isResizing ||
    rawAppState.resizingElement ||
    rawAppState.isRotating ||
    rawAppState.isCropping ||
    rawAppState.newElement ||
    rawAppState.multiElement ||
    rawAppState.selectionElement
  ) {
    return true;
  }
  const activeTool = rawAppState.activeTool;
  if (
    activeTool &&
    typeof activeTool === 'object' &&
    (activeTool as Record<string, unknown>).type === 'hand' &&
    rawAppState.cursorButton === 'down'
  ) {
    return true;
  }
  const selectedLinear = rawAppState.selectedLinearElement;
  if (selectedLinear && typeof selectedLinear === 'object') {
    const rec = selectedLinear as Record<string, unknown>;
    if (rec.isDragging === true) {
      return true;
    }
    if (rawAppState.cursorButton === 'down' && rec.elbowed === true) {
      const pds = rec.pointerDownState as Record<string, unknown> | null | undefined;
      const seg = pds?.segmentMidpoint as Record<string, unknown> | null | undefined;
      if (typeof seg?.index === 'number') {
        return true;
      }
    }
  }
  const linear = rawAppState.editingLinearElement;
  if (linear && typeof linear === 'object') {
    if ((linear as Record<string, unknown>).isDragging === true || rawAppState.cursorButton === 'down') {
      return true;
    }
  }
  return false;
}

function cloneJsonValueFast(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value as number) ? value : null;
  if (t === 'bigint') throw new TypeError('Cannot serialize BigInt');
  if (t !== 'object') return undefined;

  const obj = value as Record<string, unknown> & { toJSON?: () => unknown };
  if (typeof obj.toJSON === 'function') {
    const converted = obj.toJSON();
    if (converted !== obj) {
      return cloneJsonValueFast(converted, seen);
    }
  }
  if (seen.has(obj)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const out = new Array<unknown>(obj.length);
      for (let i = 0; i < obj.length; i += 1) {
        const cloned = cloneJsonValueFast(obj[i], seen);
        out[i] = cloned === undefined ? null : cloned;
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      const cloned = cloneJsonValueFast(obj[key], seen);
      if (cloned !== undefined) {
        out[key] = cloned;
      }
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

export function sanitizeExcalidrawAppState(value: Record<string, unknown> | null): Record<string, unknown> {
  if (!value) return {};
  const seen = new WeakSet<object>();
  seen.add(value);
  const out: Record<string, unknown> = {};
  try {
    for (const key of Object.keys(value)) {
      if (STRIPPED_EXCALIDRAW_APP_STATE_KEYS.has(key)) continue;
      const cloned = cloneJsonValueFast(value[key], seen);
      if (cloned !== undefined) {
        out[key] = cloned;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function cloneJsonArray(value: readonly unknown[]): unknown[] {
  return cloneJson(value, []);
}

function cloneJsonRecord(value: Record<string, unknown>): Record<string, unknown> {
  return cloneJson(value, {});
}

function cloneJson<T>(value: unknown, fallback: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return fallback;
  }
}

function isSketchRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readSketchNumber(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}
