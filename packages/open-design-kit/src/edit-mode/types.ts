export type ManualEditKind = 'text' | 'link' | 'image' | 'container';

export interface ManualEditRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ManualEditComputedSummary {
  display: string;
  position: string;
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  lineHeight: string;
  letterSpacing: string;
  color: string;
  backgroundColor: string;
  borderColor: string;
  borderRadius: string;
  padding: string;
  margin: string;
}

export interface ManualEditMeasurement {
  label: string;
  value: number;
  orientation: 'horizontal' | 'vertical';
  from: ManualEditRect;
  to: ManualEditRect;
}

export interface ManualEditAlignmentGuide {
  orientation: 'horizontal' | 'vertical';
  position: number;
  label: string;
}

export interface ManualEditTextSegment {
  slot: number;
  text: string;
}

export interface ManualEditItemKey {
  attr: string;
  value: string;
  depthUp: number;
}

export interface ManualEditPatchTargetMeta {
  tagName?: string;
  className?: string;
  beforeText?: string;
  beforeSegments?: Record<number, string>;
  beforeStyles?: Record<string, string>;
  beforeAttrs?: Record<string, string>;
  itemKey?: ManualEditItemKey;
}

export interface ManualEditFields {
  text?: string;
  textSegments?: ManualEditTextSegment[];
  href?: string;
  src?: string;
  alt?: string;
  placeholder?: string;
}

export interface ManualEditHierarchyItem {
  id: string;
  tagName: string;
  kind: ManualEditKind;
  label: string;
}

export interface ManualEditStyles {
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  color: string;
  textAlign: string;
  lineHeight: string;
  letterSpacing: string;
  width: string;
  height: string;
  minHeight: string;
  gap: string;
  flexDirection: string;
  justifyContent: string;
  alignItems: string;
  backgroundColor: string;
  opacity: string;
  padding: string;
  paddingTop: string;
  paddingRight: string;
  paddingBottom: string;
  paddingLeft: string;
  margin: string;
  marginTop: string;
  marginRight: string;
  marginBottom: string;
  marginLeft: string;
  border: string;
  borderTopWidth: string;
  borderRightWidth: string;
  borderBottomWidth: string;
  borderLeftWidth: string;
  borderStyle: string;
  borderColor: string;
  borderRadius: string;
  /* Free drag-to-reposition writes a translate() here (on top of the element's
     own layout position), persisted like any other inline style. `display` is
     bumped to inline-block for inline elements so the translate takes effect. */
  transform: string;
  display: string;
}

export interface ManualEditTarget {
  id: string;
  kind: ManualEditKind;
  label: string;
  tagName: string;
  className: string;
  text: string;
  rect: ManualEditRect;
  fields: ManualEditFields;
  attributes: Record<string, string>;
  styles: ManualEditStyles;
  computedSummary?: ManualEditComputedSummary;
  parentRect?: ManualEditRect;
  siblingRects?: ManualEditRect[];
  measurements?: ManualEditMeasurement[];
  alignmentGuides?: ManualEditAlignmentGuide[];
  isLayoutContainer: boolean;
  parentDisplay?: string;
  parentFlexDirection?: string;
  siblingIndex?: number;
  siblingCount?: number;
  isHidden?: boolean;
  canEditText?: boolean;
  capturesHotkeys?: boolean;
  initialText?: string;
  initialTextSegments?: Record<number, string>;
  initialInlineStyles?: Record<string, string>;
  initialAttributes?: Record<string, string>;
  itemKey?: ManualEditItemKey;
  ancestors?: ManualEditHierarchyItem[];
  children?: ManualEditHierarchyItem[];
  outerHtml: string;
}

export type ManualEditPatch =
  | { id: string; kind: 'set-text'; value: string; meta?: ManualEditPatchTargetMeta }
  | { id: string; kind: 'set-text-segment'; segmentIndex: number; value: string; meta?: ManualEditPatchTargetMeta }
  | { id: string; kind: 'set-link'; text: string; href: string; meta?: ManualEditPatchTargetMeta }
  | { id: string; kind: 'set-image'; src: string; alt: string; meta?: ManualEditPatchTargetMeta }
  | { id: string; kind: 'remove-element'; meta?: ManualEditPatchTargetMeta }
  | { kind: 'set-token'; token: string; value: string }
  | { id: string; kind: 'set-style'; styles: Partial<ManualEditStyles>; meta?: ManualEditPatchTargetMeta }
  | { id: string; kind: 'set-attributes'; attributes: Record<string, string>; meta?: ManualEditPatchTargetMeta }
  | { id: string; kind: 'set-outer-html'; html: string; meta?: ManualEditPatchTargetMeta }
  | { id: string; kind: 'reorder-sibling'; direction: 'prev' | 'next'; steps?: number; meta?: ManualEditPatchTargetMeta }
  | { id: string; kind: 'duplicate-element'; newId?: string; meta?: ManualEditPatchTargetMeta }
  | { id: string; kind: 'insert-html'; position: 'before' | 'after' | 'inside'; html: string; newId?: string; meta?: ManualEditPatchTargetMeta }
  | { kind: 'set-full-source'; source: string };

export interface ManualEditTargetMessage {
  type: 'od-edit-targets';
  targets: ManualEditTarget[];
}

export interface ManualEditSelectMessage {
  type: 'od-edit-select';
  target: ManualEditTarget;
  selectedIds?: string[];
}

export interface ManualEditHoverMessage {
  type: 'od-edit-hover';
  target: ManualEditTarget;
}

export interface ManualEditBackgroundMessage {
  type: 'od-edit-background';
}

export interface ManualEditPreviewAppliedMessage {
  type: 'od-edit-preview-style-applied';
  id: string;
  version: number;
  ok: boolean;
  error?: string;
}

export interface ManualEditTextCommitMessage {
  type: 'od-edit-text-commit';
  id: string;
  value: string;
  segmentIndex?: number;
}

export interface ManualEditTextInputMessage {
  type: 'od-edit-text-input';
  id: string;
  value: string;
  segmentIndex?: number;
}

export interface ManualEditTextSessionMessage {
  type: 'od-edit-text-session';
  id: string;
  active: boolean;
  segmentIndex?: number;
  changed?: boolean;
  committed?: boolean;
}

/** Free drag-to-reposition finished: the element's new translate() value, to
 *  be committed as a pending style so the panel's Save persists it. */
export interface ManualEditDragCommitMessage {
  type: 'od-edit-drag-commit';
  id: string;
  transform: string;
  /** Set when an inline element was bumped to inline-block so the translate
   *  applies; persisted alongside the transform. */
  display?: string;
}

export interface ManualEditCanvasFocusMessage {
  type: 'od-edit-canvas-focus';
  focused: boolean;
}

export interface ManualEditHistoryHotkeyMessage {
  type: 'od-edit-history-hotkey';
  action: 'undo' | 'redo';
}

export interface ManualEditDeleteHotkeyMessage {
  type: 'od-edit-delete-hotkey';
  id: string;
}

export interface ManualEditDuplicateHotkeyMessage {
  type: 'od-edit-duplicate-hotkey';
  id: string;
}

export interface ManualEditReorderCommitMessage {
  type: 'od-edit-reorder-commit';
  id: string;
  direction: 'prev' | 'next';
  steps: number;
}

export interface ManualEditDropInsertMessage {
  type: 'od-edit-drop-insert';
  id: string;
  position: 'before' | 'after' | 'inside';
  html: string;
  label?: string;
}

export interface ManualEditDropResourceMessage {
  type: 'od-edit-drop-resource';
  id: string;
  tagName: string;
  position: 'before' | 'after' | 'inside';
  targetBox?: {
    width?: number;
    height?: number;
    className?: string;
    style?: string;
  };
  resource: {
    id: string;
    kind: string;
    uri: string;
    name: string;
    sha256?: string;
    fontFamily?: string;
    html?: string;
  };
}

export interface ManualEditFigmaSvgResultMessage {
  type: 'od-edit-figma-svg-result';
  requestId: string;
  id: string;
  svg: string;
}

export type ManualEditBridgeMessage =
  | ManualEditTargetMessage
  | ManualEditSelectMessage
  | ManualEditHoverMessage
  | ManualEditBackgroundMessage
  | ManualEditPreviewAppliedMessage
  | ManualEditTextCommitMessage
  | ManualEditTextInputMessage
  | ManualEditTextSessionMessage
  | ManualEditDragCommitMessage
  | ManualEditCanvasFocusMessage
  | ManualEditHistoryHotkeyMessage
  | ManualEditDeleteHotkeyMessage
  | ManualEditDuplicateHotkeyMessage
  | ManualEditReorderCommitMessage
  | ManualEditDropInsertMessage
  | ManualEditDropResourceMessage
  | ManualEditFigmaSvgResultMessage;

export const MANUAL_EDIT_STYLE_PROPS: readonly (keyof ManualEditStyles)[] = [
  'fontFamily', 'fontSize', 'fontWeight', 'color', 'textAlign', 'lineHeight', 'letterSpacing',
  'width', 'height', 'minHeight',
  'gap', 'flexDirection', 'justifyContent', 'alignItems',
  'backgroundColor', 'opacity',
  'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'border', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'borderStyle', 'borderColor', 'borderRadius',
  'transform', 'display',
];

export function emptyManualEditStyles(): ManualEditStyles {
  return MANUAL_EDIT_STYLE_PROPS.reduce<ManualEditStyles>((acc, key) => {
    acc[key] = '';
    return acc;
  }, {} as ManualEditStyles);
}

export interface PrototypeContrastFailure {
  theme: 'light' | 'dark';
  selector: string;
  text: string;
  fg: string;
  bg: string;
  ratio: number;
  required: number;
}

export interface PrototypeUnlabeledButtonFinding {
  selector: string;
  tag: string;
  htmlSnippet: string;
}

export interface PrototypeMobileOverflowFinding {
  viewportWidth: number;
  scrollWidth: number;
  overflowPx: number;
  offendingSelectors: string[];
}

export interface PrototypeFirstFrameTelemetry {
  runtimeErrors: string[];
  contrastFailures: PrototypeContrastFailure[];
  unlabeledButtons: PrototypeUnlabeledButtonFinding[];
  mobileOverflow: PrototypeMobileOverflowFinding | null;
  blockedOrBrokenAssets?: string[];
}

export interface StreamingPreviewShellOptions {
  filePath?: string;
  designTokensCss?: string;
  explicitTweaksCss?: string;
  themePolarity?: 'auto' | 'light' | 'dark';
  effectiveTheme?: 'light' | 'dark';
  parentOrigin?: string;
  allowExternalAssets?: boolean;
  designSystemOverride?: boolean;
  renderProfile?: 'live' | 'flow' | 'thumbnail' | 'pdf';
  resourceLock?: Record<string, string>;
}
