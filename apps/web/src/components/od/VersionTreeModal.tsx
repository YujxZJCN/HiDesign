'use client';

import React, { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowUpRight,
  Bookmark,
  Camera,
  Check,
  ChevronRight,
  Code2,
  Columns2,
  Eye,
  FileText,
  GitBranch,
  GitFork,
  Layers,
  Link2,
  Monitor,
  Moon,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  SlidersHorizontal,
  Smartphone,
  Sun,
  Tablet,
  Trash2,
  User,
  X,
} from 'lucide-react';
import {
  areSketchScenesEquivalent,
  buildVersionTreeGraph,
  computeSketchContentRev,
  detectHtmlDeclarativeViewStates,
  extractHtmlTitle,
  findSmartPredecessorVersion,
  formatCollaboratorDisplayName,
  formatVersionTimestamp,
  formatVersionTimestampRange,
  getArtifactVersionKey,
  getBranchColor,
  getBranchDisplayLabel,
  getTweaksThemePolarity,
  getVersionAuthorKey,
  getWorkspaceRoleLabel,
  isCustomVersionBranch,
  localizeSystemVersionLabel,
  normalizePrototypeViewState,
  resolveActiveCanvasVersionId,
  resolveEffectiveThemePolarity,
  resolveParentVersionId,
  resolveVersionPreviewTargetSnapshot,
  summarizeVersionDeltaConcise,
  type ArtifactVersionRecord,
  type AuthMode,
  type DesignTweaks,
  type PrototypeViewState,
  type ScreenSpec,
  type StageMode,
  type ThemePolarity,
  type UiLocale,
  type VersionTreeGraphResult,
  type VersionTreeRow,
} from '@hidesign/shared';
import {
  VersionVisualStage,
  type VersionCompareSideOption,
  type VersionStageViewMode,
  type VersionViewportPreset,
} from './VersionVisualStage';
import { StudioSelect } from './StudioSelect';
import { InfoTip } from './InfoTip';
import { RawText, useI18n } from '../../lib/i18n';
import { buildBranchTintBackground, resolveBranchUiColor } from '../../lib/studioTheme';

const LIVE_TARGET_ID = '__LIVE_CANVAS__';
const ALL_PROTOTYPE_TARGET_KEY = '__ALL_PROTOTYPE__';
const DEFAULT_FILTER_KEY = 'all|all|all|all|false|false|';
const LANE_SPACING = 16;
const LANE_LEFT_PAD = 11;

const PREVIEW_STATE_OPTIONS: ReadonlyArray<{ id: PrototypeViewState; label: string }> = [
  { id: 'populated', label: '正常' },
  { id: 'empty', label: '空态' },
  { id: 'loading', label: '加载' },
  { id: 'error', label: '异常' },
];

const PREVIEW_THEME_OPTIONS: ReadonlyArray<{
  id: ThemePolarity;
  label: string;
  title: string;
}> = [
  { id: 'auto', label: '跟随', title: '跟随当前设计规范默认明暗' },
  { id: 'light', label: '浅色', title: '预览浅色主题' },
  { id: 'dark', label: '深色', title: '预览深色主题' },
];

const EMPTY_VERSION_GRAPH: VersionTreeGraphResult = {
  rows: [],
  maxLanes: 1,
  branches: [],
  filePaths: [],
  authors: [],
  totalCount: 0,
  filteredCount: 0,
  backupCount: 0,
  pinnedCount: 0,
  branchCount: 0,
  customBranchCount: 0,
  hasCustomBranches: false,
  activeCanvasVersionId: null,
  metaById: new Map(),
  hasUnsavedLiveChanges: {},
};

export interface VersionTreeFilterValues {
  filterStage: 'all' | 'prototype' | 'sketch';
  filterFilePath: string;
  filterBranch: string;
  filterAuthor?: string;
  onlyPinned: boolean;
  hideBackups: boolean;
  collapseMicroEdits: boolean;
}

export interface EffectiveVersionFilters extends VersionTreeFilterValues {
  filterAuthor: string;
  hasStaleFilePath: boolean;
  hasStaleBranch: boolean;
  hasStaleAuthor: boolean;
  hasStaleHideBackups: boolean;
  hasStaleCollapseMicroEdits: boolean;
  showCollapseChip: boolean;
}

export type VersionTreeFilterAction =
  | { type: 'stage'; stage: 'all' | 'prototype' | 'sketch' }
  | { type: 'filePath'; filePath: string }
  | { type: 'branch'; branch: string }
  | { type: 'author'; author: string }
  | { type: 'toggleHideBackups' };

const DEFAULT_EFFECTIVE_FILTERS: EffectiveVersionFilters = {
  filterStage: 'all',
  filterFilePath: 'all',
  filterBranch: 'all',
  filterAuthor: 'all',
  onlyPinned: false,
  hideBackups: false,
  collapseMicroEdits: false,
  hasStaleFilePath: false,
  hasStaleBranch: false,
  hasStaleAuthor: false,
  hasStaleHideBackups: false,
  hasStaleCollapseMicroEdits: false,
  showCollapseChip: false,
};

/**
 * Reconciles raw left-rail filter state against the current version list synchronously so
 * deleted pages/branches/authors or collapsed dropdowns never cause a 1-frame empty flash or invisible trap.
 */
export function resolveEffectiveVersionFilters(
  versions: ArtifactVersionRecord[],
  raw: VersionTreeFilterValues
): EffectiveVersionFilters {
  const filePathSet = new Set<string>();
  const branchSet = new Set<string>();
  const authorSet = new Set<string>();
  let hasBackups = false;

  for (const v of versions) {
    if (v.kind !== 'excalidraw_scene' && v.filePath) filePathSet.add(v.filePath);
    if (v.branchName) branchSet.add(v.branchName);
    const authorKey = getVersionAuthorKey(v);
    if (authorKey) authorSet.add(authorKey);
    if (v.branchName === 'backup') hasBackups = true;
  }

  const rawAuthor = raw.filterAuthor || 'all';
  const hasStaleFilePath =
    raw.filterFilePath !== 'all' &&
    (raw.filterStage === 'sketch' ||
      filePathSet.size <= 1 ||
      !filePathSet.has(raw.filterFilePath));
  const hasStaleBranch =
    raw.filterBranch !== 'all' &&
    (branchSet.size <= 1 || !branchSet.has(raw.filterBranch));
  const hasStaleAuthor =
    rawAuthor !== 'all' && (authorSet.size <= 1 || !authorSet.has(rawAuthor));
  const hasStaleHideBackups = raw.hideBackups && !hasBackups;
  const hasStaleCollapseMicroEdits = raw.collapseMicroEdits && versions.length < 6;
  const effectiveCollapseMicroEdits = hasStaleCollapseMicroEdits ? false : raw.collapseMicroEdits;

  return {
    filterStage: raw.filterStage,
    filterFilePath: hasStaleFilePath ? 'all' : raw.filterFilePath,
    filterBranch: hasStaleBranch ? 'all' : raw.filterBranch,
    filterAuthor: hasStaleAuthor ? 'all' : rawAuthor,
    onlyPinned: raw.onlyPinned,
    hideBackups: hasStaleHideBackups ? false : raw.hideBackups,
    collapseMicroEdits: effectiveCollapseMicroEdits,
    hasStaleFilePath,
    hasStaleBranch,
    hasStaleAuthor,
    hasStaleHideBackups,
    hasStaleCollapseMicroEdits,
    showCollapseChip: versions.length >= 8 || effectiveCollapseMicroEdits,
  };
}

/**
 * Resolves interactive transitions across the `[全部 | 原型 | 草图]` tabs,
 * `[全部页面]` dropdown, `[全部分支]` dropdown, and `隐藏自动备份` toggle while preventing
 * mutually-exclusive system-filter dead-ends (without silently clearing custom branches).
 */
export function resolveNextVersionFilters(
  versions: ArtifactVersionRecord[],
  current: VersionTreeFilterValues,
  action: VersionTreeFilterAction
): VersionTreeFilterValues {
  const next: VersionTreeFilterValues = { ...current };
  const hasSketchOnBranch = (br: string) =>
    versions.some((v) => v.kind === 'excalidraw_scene' && v.branchName === br);
  const hasPrototypeOnBranch = (br: string, fp?: string) =>
    versions.some(
      (v) =>
        v.kind !== 'excalidraw_scene' &&
        v.branchName === br &&
        (!fp || fp === 'all' || v.filePath === fp)
    );

  if (action.type === 'stage') {
    next.filterStage = action.stage;
    if (action.stage === 'sketch') {
      next.filterFilePath = 'all';
      if (
        (next.filterBranch === 'main' || next.filterBranch === 'manual-edit') &&
        !hasSketchOnBranch(next.filterBranch)
      ) {
        next.filterBranch = 'all';
      }
    } else if (action.stage === 'prototype') {
      if (next.filterBranch === 'sketch' && !hasPrototypeOnBranch('sketch')) {
        next.filterBranch = 'all';
      }
    }
    return next;
  }

  if (action.type === 'filePath') {
    next.filterFilePath = action.filePath;
    if (
      action.filePath !== 'all' &&
      next.filterBranch === 'sketch' &&
      !hasPrototypeOnBranch('sketch', action.filePath)
    ) {
      next.filterBranch = 'all';
    }
    return next;
  }

  if (action.type === 'branch') {
    next.filterBranch = action.branch;
    if (action.branch === 'backup' && next.hideBackups) {
      next.hideBackups = false;
    }
    if (action.branch === 'sketch' && !hasPrototypeOnBranch('sketch')) {
      if (next.filterStage === 'prototype') next.filterStage = 'all';
      if (next.filterFilePath !== 'all') next.filterFilePath = 'all';
    } else if (
      (action.branch === 'main' || action.branch === 'manual-edit') &&
      next.filterStage === 'sketch' &&
      !hasSketchOnBranch(action.branch)
    ) {
      next.filterStage = 'all';
    }
    return next;
  }

  if (action.type === 'author') {
    next.filterAuthor = action.author;
    return next;
  }

  if (action.type === 'toggleHideBackups') {
    next.hideBackups = !next.hideBackups;
    if (next.hideBackups && next.filterBranch === 'backup') {
      next.filterBranch = 'all';
    }
    return next;
  }

  return next;
}

function formatCompactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatArtifactDisplayName(artifactKey: string, locale: UiLocale = 'zh'): string {
  return artifactKey === 'sketch' ? (locale === 'en' ? 'Sketch Canvas' : '草图画布') : artifactKey;
}

function suggestNextBranchName(existingBranches: string[], locale: UiLocale = 'zh'): string {
  const existing = new Set(existingBranches);
  const prefix = locale === 'en' ? 'Option' : '方案';
  for (let i = 2; i < 99; i += 1) {
    const cand = `${prefix}-${i}`;
    if (!existing.has(cand)) return cand;
  }
  return `${prefix}-${Date.now().toString(36).slice(-3)}`;
}

/* ----------------------------------------------------------------------------
   SVG Git-Graph Rail Cell (single-track timeline or multi-lane branch curves)
   ---------------------------------------------------------------------------- */

const TreeRailCell: React.FC<{
  row: VersionTreeRow;
  maxLanes: number;
  selected: boolean;
}> = React.memo(({ row, maxLanes, selected }) => {
  const effectiveLanes = Math.max(1, maxLanes);
  const laneSpacing = effectiveLanes > 8 ? 10 : effectiveLanes > 5 ? 12 : LANE_SPACING;
  const width = Math.max(26, (effectiveLanes - 1) * laneSpacing + LANE_LEFT_PAD * 2);
  const cx = (lane: number) => LANE_LEFT_PAD + lane * laneSpacing;
  const nodeX = cx(row.lane);
  const midY = 34;

  return (
    <div className="relative shrink-0 self-stretch" style={{ width }}>
      <svg
        width={width}
        height="100%"
        viewBox={`0 0 ${width} 68`}
        preserveAspectRatio="none"
        className="absolute inset-0 h-full w-full overflow-visible"
        aria-hidden="true"
      >
        {row.passThroughLanes.map((pt) => (
          <line
            key={`pt-${pt.lane}`}
            x1={cx(pt.lane)}
            y1={0}
            x2={cx(pt.lane)}
            y2={68}
            stroke={resolveBranchUiColor(pt.color)}
            strokeWidth={1.6}
            strokeOpacity={0.55}
            vectorEffect="non-scaling-stroke"
          />
        ))}

        {row.hasLineAbove && (
          <line
            x1={nodeX}
            y1={0}
            x2={nodeX}
            y2={midY}
            stroke={resolveBranchUiColor(row.color)}
            strokeWidth={1.6}
            strokeOpacity={effectiveLanes === 1 ? 0.22 : 0.72}
            vectorEffect="non-scaling-stroke"
          />
        )}

        {row.hasLineBelow && (
          <line
            x1={nodeX}
            y1={midY}
            x2={nodeX}
            y2={68}
            stroke={resolveBranchUiColor(row.color)}
            strokeWidth={1.6}
            strokeOpacity={effectiveLanes === 1 ? 0.22 : 0.72}
            vectorEffect="non-scaling-stroke"
          />
        )}

        {row.incomingCurves.map((c, idx) => {
          const x1 = cx(c.fromLane);
          const x2 = cx(c.toLane);
          return (
            <path
              key={`in-${idx}`}
              d={`M ${x1} 0 C ${x1} ${midY * 0.65}, ${x2} ${midY * 0.35}, ${x2} ${midY}`}
              fill="none"
              stroke={resolveBranchUiColor(c.color)}
              strokeWidth={1.8}
              strokeOpacity={0.8}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}

        {row.outgoingCurve && (
          <path
            d={`M ${cx(row.outgoingCurve.fromLane)} ${midY} C ${cx(row.outgoingCurve.fromLane)} ${midY + 22}, ${cx(row.outgoingCurve.toLane)} ${midY + 12}, ${cx(row.outgoingCurve.toLane)} 68`}
            fill="none"
            stroke={resolveBranchUiColor(row.outgoingCurve.color)}
            strokeWidth={1.8}
            strokeOpacity={0.8}
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>

      {/* Crisp commit node dot anchored at midY */}
      <div
        className="pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2"
        style={{ left: nodeX }}
      >
        {row.kind === 'burst' ? (
          <span
            className="block h-2.5 w-2.5 rounded-[3px] border bg-white"
            style={{ borderColor: resolveBranchUiColor(row.color) }}
          />
        ) : row.kind === 'group' ? (
          row.hasPinnedMember ? (
            <span
              className="grid h-3.5 w-3.5 place-items-center rounded-full border-2 border-white shadow-xs"
              style={{
                backgroundColor: selected
                  ? 'var(--branch-main, #181715)'
                  : 'var(--studio-accent, #b84a27)',
                boxShadow: selected ? '0 0 0 2px var(--border-strong, rgba(24,23,21,0.22))' : undefined,
              }}
            >
              <span className="h-1 w-1 rounded-full bg-white" />
            </span>
          ) : (
            <span
              className="grid h-3 w-3 place-items-center rounded-full border-[1.75px] border-white"
              style={{
                backgroundColor: resolveBranchUiColor(row.color),
                boxShadow: selected
                  ? `0 0 0 2px color-mix(in srgb, ${resolveBranchUiColor(row.color)} 32%, transparent)`
                  : '0 0 0 1px var(--border-strong, rgba(24,23,21,0.18))',
              }}
            >
              <span className="h-1 w-1 rounded-full bg-white" />
            </span>
          )
        ) : row.meta.version.pinned ? (
          <span
            className="grid h-3.5 w-3.5 place-items-center rounded-full border-2 border-white shadow-xs"
            style={{
              backgroundColor: selected
                ? 'var(--branch-main, #181715)'
                : 'var(--studio-accent, #b84a27)',
              boxShadow: selected ? '0 0 0 2px var(--border-strong, rgba(24,23,21,0.22))' : undefined,
            }}
          >
            <span className="h-1 w-1 rounded-full bg-white" />
          </span>
        ) : row.meta.isBackup ? (
          <span
            className="block h-2.5 w-2.5 rounded-full border-[1.75px] bg-white"
            style={{
              borderColor: selected
                ? 'var(--branch-main, #181715)'
                : resolveBranchUiColor(row.color),
              boxShadow: selected ? '0 0 0 2px var(--border-strong, rgba(24,23,21,0.18))' : undefined,
            }}
          />
        ) : row.meta.isBranchPoint || row.meta.isForkRoot ? (
          <span
            className="block h-3 w-3 rounded-full border-2 border-white"
            style={{
              backgroundColor: resolveBranchUiColor(row.color),
              boxShadow: selected
                ? `0 0 0 2px ${resolveBranchUiColor(row.color)}`
                : `0 0 0 1.5px color-mix(in srgb, ${resolveBranchUiColor(row.color)} 36%, transparent)`,
            }}
          />
        ) : (
          <span
            className="block h-2.5 w-2.5 rounded-full border-[1.5px] border-white"
            style={{
              backgroundColor: resolveBranchUiColor(row.color),
              boxShadow: selected
                ? `0 0 0 2px color-mix(in srgb, ${resolveBranchUiColor(row.color)} 32%, transparent)`
                : undefined,
            }}
          />
        )}
      </div>
    </div>
  );
});
TreeRailCell.displayName = 'TreeRailCell';

/* ----------------------------------------------------------------------------
   Main VersionTreeModal Props & Component
   ---------------------------------------------------------------------------- */

export type CreateVersionSnapshotInput =
  | {
      kind: 'prototype_html' | 'excalidraw_scene';
      filePath: string;
      label: string;
      note?: string;
      pinned?: boolean;
    }
  | {
      kind: 'prototype_batch';
      filePaths: string[];
      label: string;
      note?: string;
      pinned?: boolean;
    };

export interface VersionTreeModalProps {
  open: boolean;
  projectId?: string;
  hydrating?: boolean;
  projectName: string;
  versions: ArtifactVersionRecord[];
  currentFiles: Record<string, string>;
  currentSketchJson: string;
  activeStage: StageMode;
  activeScreenFilePath: string;
  /** Optional normalized screen specs (order + Chinese titles) for multi-page awareness */
  screens?: ScreenSpec[];
  /** Optional default entry screen filePath for multi-page projects */
  entryFilePath?: string;
  /** Optional active prototype view state carried from workspace into Version Studio preview */
  initialViewState?: PrototypeViewState;
  /** Optional active prototype viewport preset carried from workspace into Version Studio preview */
  initialViewport?: VersionViewportPreset;
  activeVersionByKey?: Record<string, string>;
  tokensCss: string;
  tokensPending?: boolean;
  tweaks: DesignTweaks;
  agentBusy?: boolean;
  canWriteProject?: boolean;
  currentUserId?: string;
  authMode?: AuthMode;
  onRefreshVersions?: () => void | Promise<void>;
  refreshingVersions?: boolean;
  onClose: () => void;
  /** Switches workspace stage/screen locally without firing a fake restore write or toast */
  onFocusLiveArtifact?: (
    target: { stage: 'sketch' } | { stage: 'prototype'; filePath: string }
  ) => void;
  onRestore: (ver: ArtifactVersionRecord) => void | Promise<boolean | void>;
  onRestoreGroup?: (
    versions: ArtifactVersionRecord[],
    opts?: { preferredFilePath?: string; groupLabel?: string }
  ) => void | Promise<boolean | void>;
  onFork: (
    ver: ArtifactVersionRecord,
    opts?: { branchName?: string; label?: string; switchToCanvas?: boolean }
  ) => void | Promise<boolean | void>;
  onCreateSnapshot?: (input: CreateVersionSnapshotInput) => void | Promise<boolean | void>;
  onUpdateVersion?: (
    versionId: string,
    patch: { label?: string; branchName?: string; pinned?: boolean; note?: string }
  ) => void | Promise<boolean | void>;
  onDeleteVersion?: (versionId: string) => void | Promise<boolean | void>;
  allowExternalAssets?: boolean;
}

function pickInitialPreferredVersion(params: {
  versions: ArtifactVersionRecord[];
  activeStage: StageMode;
  activeScreenFilePath: string;
  currentFiles?: Record<string, string>;
  currentSketchJson?: string;
  activeVersionByKey?: Record<string, string>;
}): ArtifactVersionRecord | null {
  const {
    versions,
    activeStage,
    activeScreenFilePath,
    currentFiles,
    currentSketchJson,
    activeVersionByKey,
  } = params;
  if (versions.length === 0) return null;

  if (activeStage === 'sketch' || activeStage === 'prototype') {
    const activeCanvasId = resolveActiveCanvasVersionId({
      versions,
      activeStage,
      activeScreenFilePath,
      currentFiles,
      currentSketchJson,
      activeVersionByKey,
    });
    if (activeCanvasId) {
      const matched = versions.find((v) => v.id === activeCanvasId);
      if (matched) return matched;
    }

    const activeKey = activeStage === 'sketch' ? 'sketch' : activeScreenFilePath || 'index.html';
    const checkedOutId = activeVersionByKey?.[activeKey];
    if (checkedOutId) {
      const checkedOut = versions.find(
        (v) => v.id === checkedOutId && getArtifactVersionKey(v.kind, v.filePath) === activeKey
      );
      if (checkedOut) return checkedOut;
    }
  }

  const reversed = [...versions].reverse();
  const matchesStageAndScreen = (v: ArtifactVersionRecord) =>
    activeStage === 'sketch'
      ? v.kind === 'excalidraw_scene'
      : v.kind !== 'excalidraw_scene' && v.filePath === activeScreenFilePath;

  return (
    reversed.find((v) => matchesStageAndScreen(v) && v.branchName !== 'backup') ||
    reversed.find(matchesStageAndScreen) ||
    reversed.find((v) => v.branchName !== 'backup') ||
    reversed[0] ||
    null
  );
}

export const VersionTreeModal: React.FC<VersionTreeModalProps> = ({
  open,
  projectId,
  hydrating = false,
  projectName,
  versions,
  currentFiles,
  currentSketchJson,
  activeStage,
  activeScreenFilePath,
  screens,
  entryFilePath,
  initialViewState = 'populated',
  initialViewport = 'desktop',
  activeVersionByKey,
  tokensCss,
  tokensPending = false,
  tweaks,
  allowExternalAssets = false,
  agentBusy = false,
  canWriteProject = true,
  currentUserId,
  authMode: _authMode,
  onRefreshVersions,
  refreshingVersions = false,
  onClose,
  onFocusLiveArtifact,
  onRestore,
  onRestoreGroup: rawOnRestoreGroup,
  onFork,
  onCreateSnapshot: rawOnCreateSnapshot,
  onUpdateVersion: rawOnUpdateVersion,
  onDeleteVersion: rawOnDeleteVersion,
}) => {
  const { locale, isEn, t, tx, localizeNode } = useI18n();
  const onRestoreGroup = canWriteProject ? rawOnRestoreGroup : undefined;
  const onCreateSnapshot = canWriteProject ? rawOnCreateSnapshot : undefined;
  const onUpdateVersion = canWriteProject ? rawOnUpdateVersion : undefined;
  const onDeleteVersion = canWriteProject ? rawOnDeleteVersion : undefined;

  // Filters & tree state
  const [filterStage, setFilterStage] = useState<'all' | 'prototype' | 'sketch'>('all');
  const [filterFilePath, setFilterFilePath] = useState<string>('all');
  const [filterBranch, setFilterBranch] = useState<string>('all');
  const [filterAuthor, setFilterAuthor] = useState<string>('all');
  const [onlyPinned, setOnlyPinned] = useState(false);
  const [hideBackups, setHideBackups] = useState(false);
  const [collapseMicroEdits, setCollapseMicroEdits] = useState(
    () => Boolean(open && versions.length >= 8)
  );
  const [expandedBurstIds, setExpandedBurstIds] = useState<Set<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState('');

  // Selection & visual compare state (defaults to single-pane interactive preview on open)
  const initialSelectionPair = useMemo(() => {
    if (!open || versions.length === 0) {
      return { selectedId: null, leftId: null, rightId: LIVE_TARGET_ID };
    }
    const preferred = pickInitialPreferredVersion({
      versions,
      activeStage,
      activeScreenFilePath,
      currentFiles,
      currentSketchJson,
      activeVersionByKey,
    });
    if (!preferred) {
      return { selectedId: null, leftId: null, rightId: LIVE_TARGET_ID };
    }
    const isSketch = preferred.kind === 'excalidraw_scene';
    const matchesLive = isSketch
      ? computeSketchContentRev(currentSketchJson).length > 0 &&
        areSketchScenesEquivalent(preferred.content, currentSketchJson)
      : Boolean(currentFiles[preferred.filePath] && currentFiles[preferred.filePath] === preferred.content);
    const isRemovedFromLive = !isSketch && !currentFiles[preferred.filePath]?.trim();
    if (matchesLive || isRemovedFromLive) {
      const pred = findSmartPredecessorVersion(preferred, versions);
      if (pred) {
        return { selectedId: preferred.id, leftId: pred.id, rightId: preferred.id };
      }
      return { selectedId: preferred.id, leftId: preferred.id, rightId: LIVE_TARGET_ID };
    }
    return { selectedId: preferred.id, leftId: preferred.id, rightId: LIVE_TARGET_ID };
    // Only used for frame-0 SSR / mount seed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [selectedVerId, setSelectedVerId] = useState<string | null>(initialSelectionPair.selectedId);
  const [compareLeftId, setCompareLeftId] = useState<string | null>(initialSelectionPair.leftId);
  const [compareRightId, setCompareRightId] = useState<string>(initialSelectionPair.rightId);
  const [viewMode, setViewMode] = useState<VersionStageViewMode>('preview');
  const [viewport, setViewport] = useState<VersionViewportPreset>(initialViewport);
  const [syncScroll, setSyncScroll] = useState(true);
  const [previewViewState, setPreviewViewState] = useState<PrototypeViewState>(() =>
    normalizePrototypeViewState(initialViewState)
  );
  const [previewThemePolarity, setPreviewThemePolarity] = useState<ThemePolarity>(() =>
    getTweaksThemePolarity(tweaks)
  );
  const [previewNavParams, setPreviewNavParams] = useState<{
    filePath: string;
    query?: string;
    hash?: string;
  } | null>(null);
  const [previewNavNotice, setPreviewNavNotice] = useState<string | null>(null);
  const [mobileTab, setMobileTab] = useState<'tree' | 'stage'>('tree');

  // Inline popovers & edit states
  const [createOpen, setCreateOpen] = useState(false);
  const [createTargetKey, setCreateTargetKey] = useState<string>('prototype');
  const [createLabel, setCreateLabel] = useState('');
  const [createNote, setCreateNote] = useState('');
  const [createPinned, setCreatePinned] = useState(true);

  const [forkOpen, setForkOpen] = useState(false);
  const [forkBranchDraft, setForkBranchDraft] = useState('');
  const [forkLabelDraft, setForkLabelDraft] = useState('');
  const [forkSwitchCanvas, setForkSwitchCanvas] = useState(true);

  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [envPopoverOpen, setEnvPopoverOpen] = useState(false);

  const [editingLabel, setEditingLabel] = useState(false);
  const [labelDraft, setLabelDraft] = useState('');
  const [branchDraft, setBranchDraft] = useState('');
  const [noteDraft, setNoteDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const wasOpenRef = useRef(false);
  const initializedProjectKeyRef = useRef<string | null>(null);
  const openingSelectionAppliedRef = useRef(false);
  const pendingInitialScrollTargetIdRef = useRef<string | null>(
    open
      ? pickInitialPreferredVersion({
          versions,
          activeStage,
          activeScreenFilePath,
          currentFiles,
          currentSketchJson,
          activeVersionByKey,
        })?.id ?? null
      : null
  );
  const suppressFilterAutoSelectRef = useRef(false);
  const prevFilterKeyRef = useRef(DEFAULT_FILTER_KEY);
  const pendingSelectNewestRef = useRef(false);
  const preferredPostDeleteIdRef = useRef<string | null>(null);
  const lastSelectedSnapshotMetaRef = useRef<{
    id: string;
    groupId?: string;
    filePath: string;
    kind: ArtifactVersionRecord['kind'];
  } | null>(null);
  const prevVersionCountRef = useRef(versions.length);
  const prevNewestVersionIdRef = useRef<string | null>(
    versions.length > 0 ? versions[versions.length - 1].id : null
  );
  const lastProtoCompareModeRef = useRef<'split' | 'slider'>('split');
  const lastSketchCompareModeRef = useRef<'overlay' | 'split' | 'slider'>('overlay');
  const previewNavTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const treeListRef = useRef<HTMLDivElement | null>(null);
  const createPopoverRef = useRef<HTMLFormElement | null>(null);
  const forkPopoverRef = useRef<HTMLFormElement | null>(null);
  const moreMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const envPopoverWrapRef = useRef<HTMLDivElement | null>(null);

  const deferredSearchQuery = useDeferredValue(searchQuery);

  const screenByPath = useMemo(() => {
    const map = new Map<string, ScreenSpec>();
    for (const scr of screens || []) {
      if (scr.filePath) map.set(scr.filePath, scr);
    }
    return map;
  }, [screens]);

  // Cache inferred HTML <title> for historical deleted pages so they stay human-readable
  const inferredTitleByPath = useMemo(() => {
    if (!open) return new Map<string, string>();
    const map = new Map<string, string>();
    for (let i = versions.length - 1; i >= 0; i -= 1) {
      const v = versions[i];
      if (v.kind === 'excalidraw_scene' || !v.filePath) continue;
      if (screenByPath.has(v.filePath) || map.has(v.filePath)) continue;
      const extracted = extractHtmlTitle(v.content);
      if (extracted) map.set(v.filePath, extracted);
    }
    return map;
  }, [open, versions, screenByPath]);

  const getScreenDisplayTitle = useCallback(
    (fp: string): string => {
      const explicit = screenByPath.get(fp)?.title?.trim();
      if (explicit) return explicit;
      const inferred = inferredTitleByPath.get(fp);
      if (inferred) return inferred;
      return fp.replace(/\.html$/i, '');
    },
    [screenByPath, inferredTitleByPath]
  );

  const formatScreenCompact = useCallback(
    (fp: string): string => {
      const title = getScreenDisplayTitle(fp);
      const stem = fp.replace(/\.html$/i, '');
      if (title && title.toLowerCase() !== stem.toLowerCase()) {
        return `${title} · ${fp}`;
      }
      return fp;
    },
    [getScreenDisplayTitle]
  );

  const formatArtifactLabel = useCallback(
    (artifactKey: string): string => {
      if (artifactKey === 'sketch') return formatArtifactDisplayName(artifactKey, locale);
      const title = getScreenDisplayTitle(artifactKey);
      const stem = artifactKey.replace(/\.html$/i, '');
      if (title && title.toLowerCase() !== stem.toLowerCase()) {
        return `${title} (${artifactKey})`;
      }
      return artifactKey;
    },
    [getScreenDisplayTitle, locale]
  );

  const hasLiveSketch = useMemo(
    () => (open ? computeSketchContentRev(currentSketchJson).length > 0 : false),
    [open, currentSketchJson]
  );
  const liveFilePaths = useMemo(() => {
    if (!open) return [];
    const liveKeys = Object.keys(currentFiles || {}).filter((fp) =>
      Boolean(currentFiles[fp]?.trim())
    );
    const liveSet = new Set(liveKeys);
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const scr of screens || []) {
      if (scr.filePath && liveSet.has(scr.filePath) && !seen.has(scr.filePath)) {
        seen.add(scr.filePath);
        ordered.push(scr.filePath);
      }
    }
    for (const fp of liveKeys) {
      if (!seen.has(fp)) {
        seen.add(fp);
        ordered.push(fp);
      }
    }
    return ordered;
  }, [open, currentFiles, screens]);

  // Reconcile raw filters synchronously against current versions so deletions/collapses never flash empty
  const effectiveFilters = useMemo(
    () =>
      open
        ? resolveEffectiveVersionFilters(versions, {
            filterStage,
            filterFilePath,
            filterBranch,
            filterAuthor,
            onlyPinned,
            hideBackups,
            collapseMicroEdits,
          })
        : DEFAULT_EFFECTIVE_FILTERS,
    [
      open,
      versions,
      filterStage,
      filterFilePath,
      filterBranch,
      filterAuthor,
      onlyPinned,
      hideBackups,
      collapseMicroEdits,
    ]
  );

  const applyFilterAction = useCallback(
    (action: VersionTreeFilterAction) => {
      const next = resolveNextVersionFilters(versions, effectiveFilters, action);
      if (next.filterStage !== filterStage) setFilterStage(next.filterStage);
      if (next.filterFilePath !== filterFilePath) setFilterFilePath(next.filterFilePath);
      if (next.filterBranch !== filterBranch) setFilterBranch(next.filterBranch);
      if ((next.filterAuthor || 'all') !== filterAuthor) setFilterAuthor(next.filterAuthor || 'all');
      if (next.hideBackups !== hideBackups) setHideBackups(next.hideBackups);
    },
    [versions, effectiveFilters, filterStage, filterFilePath, filterBranch, filterAuthor, hideBackups]
  );

  // Build full version graph (0ms overhead while closed)
  const graph = useMemo(
    () =>
      open
        ? buildVersionTreeGraph(versions, {
            currentFiles,
            currentSketchJson,
            activeVersionByKey,
            activeStage,
            activeScreenFilePath,
            screens,
            filterStage: effectiveFilters.filterStage,
            filterFilePath: effectiveFilters.filterFilePath,
            filterBranch: effectiveFilters.filterBranch,
            filterAuthor: effectiveFilters.filterAuthor,
            onlyPinned: effectiveFilters.onlyPinned,
            hideBackups: effectiveFilters.hideBackups,
            collapseMicroEdits: effectiveFilters.collapseMicroEdits,
            expandedBurstIds,
            searchQuery: deferredSearchQuery,
          })
        : EMPTY_VERSION_GRAPH,
    [
      open,
      versions,
      currentFiles,
      currentSketchJson,
      activeVersionByKey,
      activeStage,
      activeScreenFilePath,
      screens,
      effectiveFilters.filterStage,
      effectiveFilters.filterFilePath,
      effectiveFilters.filterBranch,
      effectiveFilters.filterAuthor,
      effectiveFilters.onlyPinned,
      effectiveFilters.hideBackups,
      effectiveFilters.collapseMicroEdits,
      expandedBurstIds,
      deferredSearchQuery,
    ]
  );

  const selectVersionSmart = useCallback(
    (ver: ArtifactVersionRecord, opts?: { preserveExplicitCompare?: boolean }) => {
      const prevVer = selectedVerId ? versions.find((v) => v.id === selectedVerId) : null;
      const wasSketch = prevVer?.kind === 'excalidraw_scene';
      setSelectedVerId(ver.id);
      setEditingLabel(false);
      setCreateOpen(false);
      setForkOpen(false);
      setMoreMenuOpen(false);
      setConfirmDeleteId(null);

      const isSketch = ver.kind === 'excalidraw_scene';
      const meta = graph.metaById.get(ver.id);
      const matchesLive = Boolean(meta?.matchesLive);
      const isRemovedFromLive =
        !isSketch && Boolean(meta?.isRemovedFromLive ?? !currentFiles[ver.filePath]?.trim());
      setPreviewNavParams((prev) => (prev && prev.filePath === ver.filePath ? prev : null));

      if (!opts?.preserveExplicitCompare) {
        // Strictly respect user's current viewMode (never hijack 'preview' back to 'split'/'overlay')
        const preserveOrAdaptViewMode = (curr: VersionStageViewMode): VersionStageViewMode => {
          if (curr === 'preview' || curr === 'code' || curr === 'summary') return curr;
          if (isSketch) {
            if (!wasSketch) return lastSketchCompareModeRef.current;
            return curr === 'slider' || curr === 'split' ? curr : 'overlay';
          }
          return curr === 'slider' ? 'slider' : lastProtoCompareModeRef.current;
        };

        if (matchesLive || isRemovedFromLive) {
          const pred = findSmartPredecessorVersion(ver, versions);
          if (pred) {
            setCompareLeftId(pred.id);
            setCompareRightId(ver.id);
          } else {
            setCompareLeftId(ver.id);
            setCompareRightId(LIVE_TARGET_ID);
          }
        } else {
          setCompareLeftId(ver.id);
          setCompareRightId(LIVE_TARGET_ID);
        }
        setViewMode(preserveOrAdaptViewMode);
      }
    },
    [currentFiles, graph.metaById, selectedVerId, versions]
  );

  // Initialize selection and sensible defaults each time modal opens or finishes summary hydration
  const effectiveProjectKey = projectId || projectName;
  useEffect(() => {
    if (open && hydrating) {
      if (initializedProjectKeyRef.current !== effectiveProjectKey) {
        setSelectedVerId(null);
        setCompareLeftId(null);
        setCompareRightId(LIVE_TARGET_ID);
        setSearchQuery('');
        setCreateOpen(false);
        setForkOpen(false);
        setMoreMenuOpen(false);
        setEnvPopoverOpen(false);
        setEditingLabel(false);
        setConfirmDeleteId(null);
      }
      return;
    }
    const needsOpenInit =
      open && (!wasOpenRef.current || initializedProjectKeyRef.current !== effectiveProjectKey);
    if (needsOpenInit) {
      wasOpenRef.current = true;
      initializedProjectKeyRef.current = effectiveProjectKey;
      openingSelectionAppliedRef.current = true;
      suppressFilterAutoSelectRef.current = true;
      setFilterStage('all');
      setFilterFilePath('all');
      setFilterBranch('all');
      setFilterAuthor('all');
      setOnlyPinned(false);
      setHideBackups(false);
      setSearchQuery('');
      setExpandedBurstIds(new Set());
      setCollapseMicroEdits(versions.length >= 8);
      setCreateOpen(false);
      setForkOpen(false);
      setMoreMenuOpen(false);
      setEnvPopoverOpen(false);
      setEditingLabel(false);
      setConfirmDeleteId(null);
      setPreviewNavNotice(null);
      setPreviewNavParams(null);
      setViewport(initialViewport);
      setPreviewViewState(normalizePrototypeViewState(initialViewState));
      setPreviewThemePolarity(getTweaksThemePolarity(tweaks));
      setMobileTab('tree');

      const preferred = pickInitialPreferredVersion({
        versions,
        activeStage,
        activeScreenFilePath,
        currentFiles,
        currentSketchJson,
        activeVersionByKey,
      });
      pendingInitialScrollTargetIdRef.current = preferred ? preferred.id : null;

      if (preferred) {
        const isSketch = preferred.kind === 'excalidraw_scene';
        const matchesLive = isSketch
          ? computeSketchContentRev(currentSketchJson).length > 0 &&
            areSketchScenesEquivalent(preferred.content, currentSketchJson)
          : Boolean(currentFiles[preferred.filePath] && currentFiles[preferred.filePath] === preferred.content);
        const isRemovedFromLive = !isSketch && !currentFiles[preferred.filePath]?.trim();
        setSelectedVerId(preferred.id);
        if (matchesLive || isRemovedFromLive) {
          const pred = findSmartPredecessorVersion(preferred, versions);
          if (pred) {
            setCompareLeftId(pred.id);
            setCompareRightId(preferred.id);
          } else {
            setCompareLeftId(preferred.id);
            setCompareRightId(LIVE_TARGET_ID);
          }
        } else {
          setCompareLeftId(preferred.id);
          setCompareRightId(LIVE_TARGET_ID);
        }
        setViewMode('preview');
      } else {
        setSelectedVerId(null);
        setCompareLeftId(null);
        setCompareRightId(LIVE_TARGET_ID);
        setViewMode('preview');
      }
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      initializedProjectKeyRef.current = null;
      pendingInitialScrollTargetIdRef.current = null;
    }
  }, [
    open,
    hydrating,
    effectiveProjectKey,
    versions,
    activeStage,
    activeScreenFilePath,
    currentFiles,
    currentSketchJson,
    activeVersionByKey,
    initialViewState,
    initialViewport,
    tweaks,
  ]);

  // Frame-0 auto-scroll alignment: keep initially selected card/batch centered on open (React StrictMode-safe)
  useEffect(() => {
    const targetId = pendingInitialScrollTargetIdRef.current;
    if (!open || hydrating || !targetId || selectedVerId !== targetId || graph.rows.length === 0) {
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      const container = treeListRef.current;
      if (!container || container.clientHeight === 0) return;
      pendingInitialScrollTargetIdRef.current = null;
      const selectedEl =
        container.querySelector<HTMLElement>('[data-selected-row="true"]') ||
        Array.from(container.querySelectorAll<HTMLElement>('[data-ver-id]')).find(
          (node) => node.dataset.verId === targetId
        );
      selectedEl?.scrollIntoView({ block: 'center' });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [open, hydrating, mobileTab, selectedVerId, graph.rows.length]);

  // Keep selectedVerId valid if versions are deleted or added; auto-select newly created snapshot/fork
  useEffect(() => {
    const newestId = versions.length > 0 ? versions[versions.length - 1].id : null;
    if (!open || hydrating) {
      openingSelectionAppliedRef.current = false;
      prevVersionCountRef.current = versions.length;
      prevNewestVersionIdRef.current = newestId;
      pendingSelectNewestRef.current = false;
      return;
    }
    if (openingSelectionAppliedRef.current) {
      openingSelectionAppliedRef.current = false;
      prevVersionCountRef.current = versions.length;
      prevNewestVersionIdRef.current = newestId;
      return;
    }
    const newestAppeared =
      Boolean(newestId) &&
      (versions.length > prevVersionCountRef.current || newestId !== prevNewestVersionIdRef.current);
    if (pendingSelectNewestRef.current && newestAppeared) {
      pendingSelectNewestRef.current = false;
      prevVersionCountRef.current = versions.length;
      prevNewestVersionIdRef.current = newestId;
      const newest = versions[versions.length - 1];
      if (newest) {
        const groupTarget = newest.groupId
          ? versions.find(
              (v) => v.groupId === newest.groupId && v.filePath === activeScreenFilePath
            ) ||
            (entryFilePath
              ? versions.find((v) => v.groupId === newest.groupId && v.filePath === entryFilePath)
              : undefined)
          : undefined;
        selectVersionSmart(groupTarget || newest);
        return;
      }
    }
    prevVersionCountRef.current = versions.length;
    prevNewestVersionIdRef.current = newestId;
    if (selectedVerId && versions.some((v) => v.id === selectedVerId)) return;
    const preferredId = preferredPostDeleteIdRef.current;
    preferredPostDeleteIdRef.current = null;
    const prevMeta = lastSelectedSnapshotMetaRef.current;

    const visibleInGraph: ArtifactVersionRecord[] = [];
    for (const r of graph.rows) {
      if (r.kind === 'version') visibleInGraph.push(r.meta.version);
      else visibleInGraph.push(...r.versions);
    }

    let contextualFallback: ArtifactVersionRecord | null = null;
    if (prevMeta?.groupId) {
      const survivingGroup = visibleInGraph.filter((v) => v.groupId === prevMeta.groupId);
      const pool =
        survivingGroup.length > 0
          ? survivingGroup
          : versions.filter((v) => v.groupId === prevMeta.groupId);
      if (pool.length > 0) {
        contextualFallback =
          pool.find((v) => v.filePath === activeScreenFilePath) ||
          (entryFilePath ? pool.find((v) => v.filePath === entryFilePath) : undefined) ||
          pool[0];
      }
    }
    if (!contextualFallback && prevMeta) {
      const targetArtifactKey = getArtifactVersionKey(prevMeta.kind, prevMeta.filePath);
      contextualFallback =
        visibleInGraph.find(
          (v) =>
            getArtifactVersionKey(v.kind, v.filePath) === targetArtifactKey &&
            v.branchName !== 'backup'
        ) ||
        visibleInGraph.find(
          (v) => getArtifactVersionKey(v.kind, v.filePath) === targetArtifactKey
        ) ||
        null;
    }

    const firstRow = graph.rows[0];
    const firstVisibleInGraph = firstRow
      ? firstRow.kind === 'version'
        ? firstRow.meta.version
        : firstRow.versions[0] || null
      : null;
    const fallback =
      (preferredId ? versions.find((v) => v.id === preferredId) : null) ||
      contextualFallback ||
      firstVisibleInGraph ||
      versions[versions.length - 1] ||
      null;
    if (fallback) {
      selectVersionSmart(fallback);
    } else {
      setSelectedVerId(null);
      setCompareLeftId(null);
      setCompareRightId(LIVE_TARGET_ID);
    }
  }, [
    open,
    hydrating,
    versions,
    selectedVerId,
    graph.rows,
    selectVersionSmart,
    activeScreenFilePath,
    entryFilePath,
  ]);

  // Sync stale filter states back to defaults if selected options disappear or controls collapse
  useEffect(() => {
    if (!open) return;
    if (effectiveFilters.hasStaleFilePath) setFilterFilePath('all');
    if (effectiveFilters.hasStaleBranch) setFilterBranch('all');
    if (effectiveFilters.hasStaleAuthor) setFilterAuthor('all');
    if (effectiveFilters.hasStaleHideBackups) setHideBackups(false);
    if (effectiveFilters.hasStaleCollapseMicroEdits) {
      setCollapseMicroEdits(false);
      setExpandedBurstIds(new Set());
    }
  }, [
    open,
    effectiveFilters.hasStaleFilePath,
    effectiveFilters.hasStaleBranch,
    effectiveFilters.hasStaleAuthor,
    effectiveFilters.hasStaleHideBackups,
    effectiveFilters.hasStaleCollapseMicroEdits,
  ]);

  // Immediately close any write popovers / inline edit state if user role is demoted to read-only
  useEffect(() => {
    if (!canWriteProject) {
      setCreateOpen(false);
      setForkOpen(false);
      setMoreMenuOpen(false);
      setEditingLabel(false);
      setConfirmDeleteId(null);
    }
  }, [canWriteProject]);

  useEffect(() => {
    return () => {
      if (previewNavTimerRef.current !== null) clearTimeout(previewNavTimerRef.current);
    };
  }, []);

  const dialogShellRef = useRef<HTMLDivElement | null>(null);
  const envPopoverPanelRef = useRef<HTMLDivElement | null>(null);
  const moreMenuPanelRef = useRef<HTMLDivElement | null>(null);

  // Dismiss popovers/menus when clicking anywhere outside them inside the modal
  useEffect(() => {
    if (!open || (!createOpen && !forkOpen && !moreMenuOpen && !envPopoverOpen)) return;
    const onPointerDownOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (createOpen && createPopoverRef.current && !createPopoverRef.current.contains(target)) {
        setCreateOpen(false);
      }
      if (forkOpen && forkPopoverRef.current && !forkPopoverRef.current.contains(target)) {
        setForkOpen(false);
      }
      if (moreMenuOpen && moreMenuWrapRef.current && !moreMenuWrapRef.current.contains(target)) {
        setMoreMenuOpen(false);
      }
      if (envPopoverOpen && envPopoverWrapRef.current && !envPopoverWrapRef.current.contains(target)) {
        setEnvPopoverOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDownOutside);
    return () => document.removeEventListener('pointerdown', onPointerDownOutside);
  }, [open, createOpen, forkOpen, moreMenuOpen, envPopoverOpen]);

  // Keep all VersionTreeModal popovers horizontally & vertically clamped inside the overflow-hidden dialog shell
  // (prevents off-screen left overhang on 375px wrapped toolbars & bottom button clipping on 844×390 landscape)
  const useIsoModalLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
  useIsoModalLayoutEffect(() => {
    if (!open || (!createOpen && !forkOpen && !moreMenuOpen && !envPopoverOpen)) return;
    if (typeof window === 'undefined') return;
    const clampPopovers = () => {
      const dlg = dialogShellRef.current;
      if (!dlg) return;
      const dr = dlg.getBoundingClientRect();
      if (dr.width <= 0 || dr.height <= 0) return;
      const pad = 8;
      const minL = dr.left + pad;
      const maxR = dr.right - pad;
      const maxB = dr.bottom - pad;
      const panels: Array<HTMLElement | null> = [
        createOpen ? createPopoverRef.current : null,
        forkOpen ? forkPopoverRef.current : null,
        envPopoverOpen ? envPopoverPanelRef.current : null,
        moreMenuOpen ? moreMenuPanelRef.current : null,
      ];
      for (const el of panels) {
        if (!el) continue;
        el.style.transform = '';
        el.style.maxHeight = '';
        const r = el.getBoundingClientRect();
        let shiftX = 0;
        if (r.right > maxR) {
          shiftX = Math.round(maxR - r.right);
        }
        if (r.left + shiftX < minL) {
          shiftX = Math.round(minL - r.left);
        }
        if (shiftX !== 0) {
          el.style.transform = `translateX(${shiftX}px)`;
        }
        const availH = Math.max(96, Math.floor(maxB - r.top));
        if (r.height > availH) {
          el.style.maxHeight = `${availH}px`;
        }
      }
    };
    clampPopovers();
    window.addEventListener('resize', clampPopovers);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', clampPopovers);
    return () => {
      window.removeEventListener('resize', clampPopovers);
      vv?.removeEventListener('resize', clampPopovers);
    };
  }, [open, createOpen, forkOpen, moreMenuOpen, envPopoverOpen, viewMode, mobileTab]);

  const selectedVer = useMemo(
    () => versions.find((v) => v.id === selectedVerId) || null,
    [versions, selectedVerId]
  );
  if (selectedVer) {
    lastSelectedSnapshotMetaRef.current = {
      id: selectedVer.id,
      groupId: selectedVer.groupId,
      filePath: selectedVer.filePath,
      kind: selectedVer.kind,
    };
  }
  const selectedMeta = selectedVer ? graph.metaById.get(selectedVer.id) || null : null;
  const selectedKind: 'prototype' | 'sketch' =
    selectedVer?.kind === 'excalidraw_scene' ? 'sketch' : 'prototype';

  // Ensure viewMode stays compatible & close prototype-only env popover when switching to sketch
  useEffect(() => {
    if (selectedKind === 'prototype' && viewMode === 'overlay') {
      setViewMode('split');
    }
    if (selectedKind === 'sketch' && envPopoverOpen) {
      setEnvPopoverOpen(false);
    }
  }, [selectedKind, viewMode, envPopoverOpen]);

  const pickPreferredGroupMember = useCallback(
    (groupVersions: ArtifactVersionRecord[]): ArtifactVersionRecord => {
      if (selectedVerId) {
        const currentInGroup = groupVersions.find((m) => m.id === selectedVerId);
        if (currentInGroup) return currentInGroup;
      }
      return (
        groupVersions.find((m) => m.filePath === activeScreenFilePath) ||
        (entryFilePath ? groupVersions.find((m) => m.filePath === entryFilePath) : undefined) ||
        groupVersions[0]
      );
    },
    [selectedVerId, activeScreenFilePath, entryFilePath]
  );

  // Visible version rows for keyboard ↑/↓ navigation (includes batch cards)
  const visibleVersionList = useMemo(() => {
    const out: ArtifactVersionRecord[] = [];
    for (const r of graph.rows) {
      if (r.kind === 'version') {
        out.push(r.meta.version);
      } else if (r.kind === 'group' && r.versions.length > 0) {
        out.push(pickPreferredGroupMember(r.versions));
      }
    }
    return out;
  }, [graph.rows, pickPreferredGroupMember]);

  // All versions currently matched by active filters (including members of batch groups & collapsed bursts)
  const filteredVisibleVersions = useMemo(() => {
    const out: ArtifactVersionRecord[] = [];
    for (const row of graph.rows) {
      if (row.kind === 'version') out.push(row.meta.version);
      else out.push(...row.versions);
    }
    return out;
  }, [graph.rows]);

  const filterKey = `${effectiveFilters.filterStage}|${effectiveFilters.filterFilePath}|${effectiveFilters.filterBranch}|${effectiveFilters.filterAuthor}|${effectiveFilters.onlyPinned}|${effectiveFilters.hideBackups}|${deferredSearchQuery}`;

  // When changing left-rail filters and the current selection is no longer in the filtered list,
  // auto-select the newest visible filtered version so the right stage never stays stuck on a hidden artifact.
  useEffect(() => {
    if (!open) {
      prevFilterKeyRef.current = filterKey;
      return;
    }
    if (suppressFilterAutoSelectRef.current) {
      if (filterKey === DEFAULT_FILTER_KEY) {
        suppressFilterAutoSelectRef.current = false;
      }
      prevFilterKeyRef.current = filterKey;
      return;
    }
    if (searchQuery !== deferredSearchQuery) return;
    if (prevFilterKeyRef.current === filterKey) return;
    prevFilterKeyRef.current = filterKey;
    if (selectedVerId && !versions.some((v) => v.id === selectedVerId)) return;
    if (
      filteredVisibleVersions.length > 0 &&
      (!selectedVerId || !filteredVisibleVersions.some((v) => v.id === selectedVerId))
    ) {
      const firstRow = graph.rows[0];
      const nextTarget =
        firstRow?.kind === 'group' && firstRow.versions.length > 0
          ? pickPreferredGroupMember(firstRow.versions)
          : filteredVisibleVersions[0];
      selectVersionSmart(nextTarget);
    }
  }, [
    open,
    filterKey,
    searchQuery,
    deferredSearchQuery,
    versions,
    filteredVisibleVersions,
    graph.rows,
    pickPreferredGroupMember,
    selectedVerId,
    selectVersionSmart,
  ]);

  // Keyboard shortcuts: Escape (layered dismiss) & Up/Down arrow traversal
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inField = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
      );

      if (e.key === 'Escape') {
        e.preventDefault();
        if (editingLabel) setEditingLabel(false);
        else if (moreMenuOpen) setMoreMenuOpen(false);
        else if (envPopoverOpen) setEnvPopoverOpen(false);
        else if (forkOpen) setForkOpen(false);
        else if (createOpen) setCreateOpen(false);
        else if (confirmDeleteId) setConfirmDeleteId(null);
        else onClose();
        return;
      }

      if (inField) return;

      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && visibleVersionList.length > 0) {
        e.preventDefault();
        const currIdx = visibleVersionList.findIndex((v) => v.id === selectedVerId);
        const nextIdx =
          currIdx < 0
            ? 0
            : e.key === 'ArrowDown'
              ? Math.min(visibleVersionList.length - 1, currIdx + 1)
              : Math.max(0, currIdx - 1);
        const nextVer = visibleVersionList[nextIdx];
        if (nextVer && nextVer.id !== selectedVerId) {
          selectVersionSmart(nextVer);
          requestAnimationFrame(() => {
            const container = treeListRef.current;
            if (!container) return;
            const el =
              Array.from(container.querySelectorAll<HTMLElement>('[data-ver-id]')).find(
                (node) => node.dataset.verId === nextVer.id
              ) || container.querySelector<HTMLElement>('[data-selected-row="true"]');
            el?.scrollIntoView({ block: 'nearest' });
          });
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [
    open,
    editingLabel,
    moreMenuOpen,
    envPopoverOpen,
    forkOpen,
    createOpen,
    confirmDeleteId,
    onClose,
    visibleVersionList,
    selectedVerId,
    selectVersionSmart,
  ]);

  // Compatible snapshot choices for A / B compare pickers
  const compatibleVersions = useMemo(() => {
    if (!selectedVer) return [];
    const sameKind = [...versions].reverse().filter((v) =>
      selectedKind === 'sketch'
        ? v.kind === 'excalidraw_scene'
        : v.kind !== 'excalidraw_scene'
    );
    if (selectedKind === 'sketch') return sameKind;
    const sameFile = sameKind.filter((v) => v.filePath === selectedVer.filePath);
    const otherFile = sameKind.filter((v) => v.filePath !== selectedVer.filePath);
    return [...sameFile, ...otherFile];
  }, [versions, selectedVer, selectedKind]);

  const isMultiPageProject = liveFilePaths.length > 1 || graph.filePaths.length > 1;

  // Coordinated multi-page group siblings for the currently inspected snapshot (deduped by filePath, ordered by screens)
  const selectedGroupSiblings = useMemo(() => {
    if (!selectedVer || selectedVer.kind === 'excalidraw_scene' || !selectedVer.groupId) {
      return [];
    }
    const byFile = new Map<string, ArtifactVersionRecord>();
    for (const v of versions) {
      if (v.kind !== 'excalidraw_scene' && v.groupId === selectedVer.groupId && v.filePath) {
        byFile.set(v.filePath, v);
      }
    }
    if (byFile.size <= 1) return [];
    const ordered: ArtifactVersionRecord[] = [];
    const seen = new Set<string>();
    for (const scr of screens || []) {
      const hit = byFile.get(scr.filePath);
      if (hit && !seen.has(scr.filePath)) {
        seen.add(scr.filePath);
        ordered.push(hit);
      }
    }
    for (const [fp, v] of byFile.entries()) {
      if (!seen.has(fp)) {
        seen.add(fp);
        ordered.push(v);
      }
    }
    return ordered;
  }, [selectedVer, versions, screens]);

  // Resolve A (before) & B (after) content, labels, filePath, and missing-file guards
  const resolveSide = useCallback(
    (sideId: string | null, fallbackVer: ArtifactVersionRecord | null) => {
      const refVer = fallbackVer || selectedVer;
      if (!refVer) {
        return {
          label: '',
          meta: '',
          content: '',
          filePath: undefined as string | undefined,
          missingNotice: undefined as string | undefined,
        };
      }
      if (sideId === LIVE_TARGET_ID) {
        if (refVer.kind === 'excalidraw_scene') {
          return {
            label: tx('当前画布（实时草图）', 'Live Canvas (Sketch)'),
            meta: tx('实时', 'Live'),
            content: currentSketchJson || '',
            filePath: 'sketch.excalidraw.json',
            missingNotice: undefined,
          };
        }
        const liveHtml = currentFiles[refVer.filePath];
        const compactScreen = formatScreenCompact(refVer.filePath);
        if (typeof liveHtml !== 'string' || !liveHtml.trim()) {
          return {
            label: isEn ? `Live Canvas (${compactScreen})` : `当前画布（${compactScreen}）`,
            meta: tx('已移除', 'Removed'),
            content: '',
            filePath: refVer.filePath,
            missingNotice: canWriteProject
              ? isEn
                ? `Screen "${compactScreen}" has been removed from the live canvas. Click "Restore Screen" in the top-right to bring it back.`
                : `当前画布中已移除页面「${compactScreen}」，点击右上角「找回此页面」即可完整找回。`
              : isEn
                ? `Screen "${compactScreen}" has been removed from the live canvas (read-only mode: you can inspect or compare this historical snapshot).`
                : `当前画布中已移除页面「${compactScreen}」（当前为只读权限，可浏览或对比此历史快照）。`,
          };
        }
        return {
          label: isEn ? `Live Canvas (${compactScreen})` : `当前画布（${compactScreen}）`,
          meta: formatCompactBytes(liveHtml.length),
          content: liveHtml,
          filePath: refVer.filePath,
          resourceLock: undefined,
          missingNotice: undefined,
        };
      }
      const found = versions.find((v) => v.id === sideId) || refVer;
      const ts = formatVersionTimestamp(found.createdAt, locale);
      const omitted = Boolean(found.contentOmitted);
      const authorDisplay = found.createdByName
        ? formatCollaboratorDisplayName(found.createdByName, locale)
        : '';
      return {
        label: localizeSystemVersionLabel(found.label, locale),
        meta: `${graph.hasCustomBranches || isCustomVersionBranch(found.branchName) ? `${getBranchDisplayLabel(found.branchName, locale)} · ` : ''}${authorDisplay ? `${authorDisplay} · ` : ''}${ts.relative}`,
        content: omitted ? '' : found.content || '',
        filePath: found.filePath,
        resourceLock: found.resourceLock,
        missingNotice: omitted
          ? tx(
              '正在从服务端载入该历史快照的完整内容，请稍候...',
              'Loading full snapshot content from server, please wait...'
            )
          : undefined,
        contentOmitted: omitted,
      };
    },
    [
      selectedVer,
      currentSketchJson,
      currentFiles,
      versions,
      formatScreenCompact,
      canWriteProject,
      graph.hasCustomBranches,
      isEn,
      locale,
      tx,
    ]
  );

  const compatibleVersionIdSet = useMemo(
    () => new Set(compatibleVersions.map((v) => v.id)),
    [compatibleVersions]
  );
  const effectiveCompareLeftId = useMemo(() => {
    if (compareLeftId === LIVE_TARGET_ID) return LIVE_TARGET_ID;
    if (compareLeftId && compatibleVersionIdSet.has(compareLeftId)) return compareLeftId;
    return selectedVerId;
  }, [compareLeftId, compatibleVersionIdSet, selectedVerId]);
  const effectiveCompareRightId = useMemo(() => {
    if (compareRightId === LIVE_TARGET_ID) return LIVE_TARGET_ID;
    if (compareRightId && compatibleVersionIdSet.has(compareRightId)) return compareRightId;
    return LIVE_TARGET_ID;
  }, [compareRightId, compatibleVersionIdSet]);

  // Keep compare dropdown state synchronized when a teammate deletes a version currently selected in A or B
  useEffect(() => {
    if (!open || !selectedVer) return;
    if (
      compareLeftId &&
      compareLeftId !== LIVE_TARGET_ID &&
      !compatibleVersionIdSet.has(compareLeftId)
    ) {
      setCompareLeftId(selectedVer.id);
    }
    if (
      compareRightId !== LIVE_TARGET_ID &&
      !compatibleVersionIdSet.has(compareRightId)
    ) {
      setCompareRightId(LIVE_TARGET_ID);
    }
  }, [open, selectedVer, compareLeftId, compareRightId, compatibleVersionIdSet]);

  const rawLeftSide = useMemo(
    () => resolveSide(effectiveCompareLeftId, selectedVer),
    [resolveSide, effectiveCompareLeftId, selectedVer]
  );
  const rawRightSide = useMemo(
    () => resolveSide(effectiveCompareRightId, selectedVer),
    [resolveSide, effectiveCompareRightId, selectedVer]
  );

  const isCrossPageCompare =
    selectedKind === 'prototype' &&
    Boolean(rawLeftSide.filePath && rawRightSide.filePath && rawLeftSide.filePath !== rawRightSide.filePath);

  const leftSide = useMemo(
    () =>
      isCrossPageCompare && rawLeftSide.filePath
        ? (() => {
            const titleTag = getScreenDisplayTitle(rawLeftSide.filePath);
            const hasPrefix = rawLeftSide.label.startsWith(`[${titleTag}]`);
            return {
              ...rawLeftSide,
              label: hasPrefix ? rawLeftSide.label : `[${titleTag}] ${rawLeftSide.label}`,
              meta: `${formatScreenCompact(rawLeftSide.filePath)} · ${rawLeftSide.meta}`,
            };
          })()
        : rawLeftSide,
    [isCrossPageCompare, rawLeftSide, formatScreenCompact, getScreenDisplayTitle]
  );
  const rightSide = useMemo(
    () =>
      isCrossPageCompare && rawRightSide.filePath
        ? (() => {
            const titleTag = getScreenDisplayTitle(rawRightSide.filePath);
            const hasPrefix = rawRightSide.label.startsWith(`[${titleTag}]`);
            return {
              ...rawRightSide,
              label: hasPrefix ? rawRightSide.label : `[${titleTag}] ${rawRightSide.label}`,
              meta: `${formatScreenCompact(rawRightSide.filePath)} · ${rawRightSide.meta}`,
            };
          })()
        : rawRightSide,
    [isCrossPageCompare, rawRightSide, formatScreenCompact, getScreenDisplayTitle]
  );

  const selectedPredecessor = useMemo(
    () => (selectedVer ? findSmartPredecessorVersion(selectedVer, versions) : null),
    [selectedVer, versions]
  );

  const selectedConciseDelta = useMemo(
    () => summarizeVersionDeltaConcise(selectedVer, selectedPredecessor, locale),
    [selectedVer, selectedPredecessor, locale]
  );

  const compareSideOptions = useMemo<VersionCompareSideOption[]>(() => {
    if (!selectedVer) return [];
    const liveOptionLabel =
      selectedKind === 'sketch'
        ? tx('当前画布（草图）', 'Live Canvas (Sketch)')
        : isEn
          ? `Live Canvas (${getScreenDisplayTitle(selectedVer.filePath)}${selectedMeta?.isRemovedFromLive ? ' · Removed' : ''})`
          : `当前画布（${getScreenDisplayTitle(selectedVer.filePath)}${selectedMeta?.isRemovedFromLive ? ' · 已移除' : ''}）`;
    return [
      { id: LIVE_TARGET_ID, label: liveOptionLabel },
      ...compatibleVersions.map((v) => {
        const displayLbl = localizeSystemVersionLabel(v.label, locale);
        return {
          id: v.id,
          label:
            selectedKind === 'prototype' && v.filePath !== selectedVer.filePath
              ? `[${getScreenDisplayTitle(v.filePath)}] ${displayLbl}`
              : displayLbl,
        };
      }),
    ];
  }, [selectedVer, selectedKind, getScreenDisplayTitle, selectedMeta?.isRemovedFromLive, compatibleVersions, isEn, locale, tx]);

  const handleSwapCompareSides = useCallback(() => {
    if (!selectedVer) return;
    const prevA = effectiveCompareLeftId || selectedVer.id;
    const prevB = effectiveCompareRightId;
    setCompareLeftId(prevB);
    setCompareRightId(prevA);
  }, [selectedVer, effectiveCompareLeftId, effectiveCompareRightId]);

  const enterVisualCompareMode = useCallback(
    (opts?: { forcePairWithPredecessor?: boolean }) => {
      if (!selectedVer) return;
      if (opts?.forcePairWithPredecessor && selectedPredecessor) {
        setCompareLeftId(selectedPredecessor.id);
        setCompareRightId(selectedVer.id);
      } else if (
        effectiveCompareLeftId === effectiveCompareRightId ||
        (!effectiveCompareLeftId && effectiveCompareRightId === LIVE_TARGET_ID)
      ) {
        if ((selectedMeta?.matchesLive || selectedMeta?.isRemovedFromLive) && selectedPredecessor) {
          setCompareLeftId(selectedPredecessor.id);
          setCompareRightId(selectedVer.id);
        } else {
          setCompareLeftId(selectedVer.id);
          setCompareRightId(LIVE_TARGET_ID);
        }
      }
      setViewMode(
        selectedKind === 'sketch'
          ? lastSketchCompareModeRef.current
          : lastProtoCompareModeRef.current
      );
    },
    [
      selectedVer,
      selectedPredecessor,
      effectiveCompareLeftId,
      effectiveCompareRightId,
      selectedMeta?.matchesLive,
      selectedMeta?.isRemovedFromLive,
      selectedKind,
    ]
  );

  // Clear any conflicting left-rail filters when programmatically focusing a sibling/linked snapshot
  const ensureVersionVisibleInFilters = useCallback(
    (target: ArtifactVersionRecord) => {
      const targetIsSketch = target.kind === 'excalidraw_scene';
      if (targetIsSketch) {
        if (filterStage === 'prototype') setFilterStage('all');
        if (filterFilePath !== 'all') setFilterFilePath('all');
      } else {
        if (filterStage === 'sketch') setFilterStage('all');
        if (filterFilePath !== 'all' && filterFilePath !== target.filePath) {
          setFilterFilePath('all');
        }
      }
      if (filterBranch !== 'all' && filterBranch !== target.branchName) {
        setFilterBranch('all');
      }
      if (filterAuthor !== 'all' && filterAuthor !== getVersionAuthorKey(target)) {
        setFilterAuthor('all');
      }
      if (onlyPinned && !target.pinned) setOnlyPinned(false);
      if (hideBackups && target.branchName === 'backup') setHideBackups(false);
      if (searchQuery) setSearchQuery('');
    },
    [filterStage, filterFilePath, filterBranch, filterAuthor, onlyPinned, hideBackups, searchQuery]
  );

  // Interactive cross-page jump & back/forward history inside Standalone Preview (`预览` mode)
  const previewSessionCounterRef = useRef(0);
  const lastPreviewSessionVerIdRef = useRef<string | null>(null);
  const isInternalPreviewNavRef = useRef(false);
  const previewHistoryRef = useRef<{
    entries: Array<{
      versionId: string;
      navParams: { filePath: string; query?: string; hash?: string } | null;
    }>;
    index: number;
  }>({ entries: [], index: -1 });
  if (!open) {
    lastPreviewSessionVerIdRef.current = null;
    isInternalPreviewNavRef.current = false;
    previewHistoryRef.current = { entries: [], index: -1 };
  } else if ((selectedVer?.id ?? null) !== lastPreviewSessionVerIdRef.current) {
    lastPreviewSessionVerIdRef.current = selectedVer?.id ?? null;
    if (isInternalPreviewNavRef.current) {
      isInternalPreviewNavRef.current = false;
    } else {
      previewSessionCounterRef.current += 1;
      previewHistoryRef.current = selectedVer
        ? { entries: [{ versionId: selectedVer.id, navParams: null }], index: 0 }
        : { entries: [], index: -1 };
    }
  }

  const handlePreviewNavigateTarget = useCallback(
    (rawTargetFilePath: string, nav?: { query?: string; hash?: string; reload?: boolean }) => {
      if (!selectedVer || selectedVer.kind === 'excalidraw_scene') return;
      const { targetFilePath, groupMatch, resolved: latestMatch } =
        resolveVersionPreviewTargetSnapshot(
          versions,
          selectedVer,
          selectedGroupSiblings,
          rawTargetFilePath
        );
      if (targetFilePath === selectedVer.filePath) {
        const nextNavParams =
          nav?.query || nav?.hash
            ? {
                filePath: selectedVer.filePath,
                query: nav.query,
                hash: nav.hash,
              }
            : null;
        setPreviewNavParams(nextNavParams);
        if (!nav?.reload) {
          const hist = previewHistoryRef.current;
          const base =
            hist.index >= 0
              ? hist.entries.slice(0, hist.index + 1)
              : [{ versionId: selectedVer.id, navParams: previewNavParams }];
          const nextEntries = [...base, { versionId: selectedVer.id, navParams: nextNavParams }];
          previewHistoryRef.current = { entries: nextEntries, index: nextEntries.length - 1 };
        }
        return;
      }
      const urlSuffix = `${nav?.query || ''}${nav?.hash || ''}`;
      if (previewNavTimerRef.current !== null) clearTimeout(previewNavTimerRef.current);
      if (latestMatch) {
        const nextNavParams =
          nav?.query || nav?.hash
            ? { filePath: latestMatch.filePath, query: nav.query, hash: nav.hash }
            : null;
        if (!nav?.reload) {
          const hist = previewHistoryRef.current;
          const base =
            hist.index >= 0
              ? hist.entries.slice(0, hist.index + 1)
              : [{ versionId: selectedVer.id, navParams: previewNavParams }];
          const nextEntries = [...base, { versionId: latestMatch.filePath ? latestMatch.id : selectedVer.id, navParams: nextNavParams }];
          previewHistoryRef.current = { entries: nextEntries, index: nextEntries.length - 1 };
        }
        ensureVersionVisibleInFilters(latestMatch);
        setPreviewNavParams(nextNavParams);
        isInternalPreviewNavRef.current = true;
        selectVersionSmart(latestMatch);
        setViewMode('preview');
        setPreviewNavNotice(
          groupMatch
            ? isEn
              ? `Switched to batch screen: ${getScreenDisplayTitle(targetFilePath)}${urlSuffix}`
              : `已切至同组页面：${getScreenDisplayTitle(targetFilePath)}${urlSuffix}`
            : isEn
              ? `Switched to latest snapshot: ${getScreenDisplayTitle(targetFilePath)}${urlSuffix}`
              : `已切至最新快照：${getScreenDisplayTitle(targetFilePath)}${urlSuffix}`
        );
      } else {
        setPreviewNavNotice(
          isEn
            ? `No snapshot history for target screen "${formatScreenCompact(targetFilePath)}${urlSuffix}"`
            : `目标页「${formatScreenCompact(targetFilePath)}${urlSuffix}」暂无历史快照`
        );
      }
      previewNavTimerRef.current = setTimeout(() => {
        previewNavTimerRef.current = null;
        setPreviewNavNotice(null);
      }, 2600);
    },
    [
      selectedVer,
      previewNavParams,
      selectedGroupSiblings,
      versions,
      ensureVersionVisibleInFilters,
      selectVersionSmart,
      getScreenDisplayTitle,
      formatScreenCompact,
      isEn,
    ]
  );

  const handlePreviewHistoryNavigate = useCallback(
    (direction: 'back' | 'forward') => {
      const hist = previewHistoryRef.current;
      const nextIdx = direction === 'back' ? hist.index - 1 : hist.index + 1;
      if (nextIdx < 0 || nextIdx >= hist.entries.length) return;
      const targetEntry = hist.entries[nextIdx];
      if (!targetEntry) return;
      const targetVer = versions.find((v) => v.id === targetEntry.versionId);
      if (!targetVer || targetVer.kind === 'excalidraw_scene') return;
      previewHistoryRef.current = { ...hist, index: nextIdx };
      ensureVersionVisibleInFilters(targetVer);
      setPreviewNavParams(targetEntry.navParams);
      if (!selectedVer || targetVer.id !== selectedVer.id) {
        isInternalPreviewNavRef.current = true;
        selectVersionSmart(targetVer);
      }
      setViewMode('preview');
    },
    [versions, selectedVer, ensureVersionVisibleInFilters, selectVersionSmart]
  );

  // Declarative 4-state coverage & theme info for the compact Layer-2 `⚙ 预览环境` popover
  const isProtoVisualInspection =
    open &&
    selectedKind === 'prototype' &&
    (viewMode === 'preview' || viewMode === 'split' || viewMode === 'slider');

  const envBeforeStates = useMemo(
    () =>
      isProtoVisualInspection && viewMode !== 'preview'
        ? detectHtmlDeclarativeViewStates(leftSide.content)
        : null,
    [isProtoVisualInspection, viewMode, leftSide.content]
  );
  const envAfterStates = useMemo(
    () =>
      isProtoVisualInspection && viewMode !== 'preview'
        ? detectHtmlDeclarativeViewStates(rightSide.content)
        : null,
    [isProtoVisualInspection, viewMode, rightSide.content]
  );
  const envInspectedStates = useMemo(
    () =>
      isProtoVisualInspection && viewMode === 'preview' && selectedVer
        ? detectHtmlDeclarativeViewStates(selectedVer.content || '')
        : null,
    [isProtoVisualInspection, viewMode, selectedVer]
  );
  const resolvedThemeInfo = useMemo(
    () => resolveEffectiveThemePolarity(tweaks, tokensCss || '', previewThemePolarity),
    [tweaks, tokensCss, previewThemePolarity]
  );

  if (!open) return null;

  // Ordered list of artifacts with unarchived live edits (active stage/screen prioritized first)
  const activeArtifactKey =
    activeStage === 'sketch' ? 'sketch' : activeScreenFilePath || 'index.html';
  const unsavedArtifactKeys = Object.entries(graph.hasUnsavedLiveChanges)
    .filter(([, dirty]) => Boolean(dirty))
    .map(([key]) => key)
    .sort((a, b) => {
      if (a === activeArtifactKey) return -1;
      if (b === activeArtifactKey) return 1;
      return a === 'sketch' ? 1 : b === 'sketch' ? -1 : a.localeCompare(b);
    });
  const unsavedPrototypeKeys = unsavedArtifactKeys.filter((k) => k !== 'sketch');
  const primaryUnsavedKey = unsavedArtifactKeys[0] || null;
  const unsavedBannerText =
    unsavedArtifactKeys.length === 1
      ? primaryUnsavedKey === 'sketch'
        ? tx('草图画布有尚未归档的新改动', 'Sketch canvas has unsaved changes')
        : isEn
          ? `${formatArtifactLabel(primaryUnsavedKey!)} has unsaved changes`
          : `${formatArtifactLabel(primaryUnsavedKey!)} 有尚未归档的新改动`
      : unsavedArtifactKeys.length > 1
        ? isEn
          ? `${formatArtifactLabel(unsavedArtifactKeys[0])} and ${unsavedArtifactKeys.length - 1} more have unsaved changes`
          : `${formatArtifactLabel(unsavedArtifactKeys[0])} 等 ${unsavedArtifactKeys.length} 项有尚未归档的新改动`
        : '';
  const unsavedBannerTitle = unsavedArtifactKeys.map(formatArtifactLabel).join(isEn ? ', ' : '、');

  const formatCreateLabelForTarget = (targetKey: string): string => {
    if (targetKey === 'sketch') return tx('草图阶段里程碑', 'Sketch Milestone');
    if (targetKey === ALL_PROTOTYPE_TARGET_KEY) {
      return isEn
        ? `Site Milestone (${liveFilePaths.length} screens)`
        : `全站里程碑快照（${liveFilePaths.length} 页）`;
    }
    const fp = targetKey.replace(/^file:/, '') || activeScreenFilePath;
    return isEn
      ? `Milestone · ${getScreenDisplayTitle(fp)}`
      : `里程碑快照 · ${getScreenDisplayTitle(fp)}`;
  };

  const openCreatePopover = (preferredArtifactKey?: string) => {
    const resolveValidTarget = (artifactKey?: string): string => {
      if (!artifactKey) return '';
      if (artifactKey === ALL_PROTOTYPE_TARGET_KEY) {
        return liveFilePaths.length > 1 ? ALL_PROTOTYPE_TARGET_KEY : '';
      }
      if (artifactKey === 'sketch') return hasLiveSketch ? 'sketch' : '';
      if (
        artifactKey === primaryUnsavedKey &&
        unsavedPrototypeKeys.length >= 2 &&
        liveFilePaths.length > 1
      ) {
        return ALL_PROTOTYPE_TARGET_KEY;
      }
      const cleanFp = artifactKey.replace(/^file:/, '');
      return liveFilePaths.includes(cleanFp) ? `file:${cleanFp}` : '';
    };
    const defaultTarget =
      resolveValidTarget(preferredArtifactKey) ||
      (activeStage === 'sketch' && hasLiveSketch
        ? 'sketch'
        : liveFilePaths.includes(activeScreenFilePath)
          ? `file:${activeScreenFilePath}`
          : liveFilePaths[0]
            ? `file:${liveFilePaths[0]}`
            : hasLiveSketch
              ? 'sketch'
              : '');
    setCreateTargetKey(defaultTarget);
    setCreateLabel(formatCreateLabelForTarget(defaultTarget));
    setCreateNote('');
    setCreatePinned(true);
    setForkOpen(false);
    setMoreMenuOpen(false);
    setEnvPopoverOpen(false);
    setCreateOpen(true);
  };

  const runGuardedWrite = (
    fn: () => void | Promise<boolean | void>,
    opts?: { onSettled?: (ok: boolean) => void }
  ) => {
    if (actionBusy) return;
    const result = fn();
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      setActionBusy(true);
      void (result as Promise<boolean | void>)
        .then((ok) => {
          opts?.onSettled?.(ok !== false);
        })
        .catch(() => {
          opts?.onSettled?.(false);
        })
        .finally(() => {
          setActionBusy(false);
        });
    } else {
      opts?.onSettled?.(true);
    }
  };

  const handleConfirmCreateSnapshot = (e: React.FormEvent) => {
    e.preventDefault();
    if (!onCreateSnapshot || actionBusy || !createTargetKey || !createLabel.trim()) return;
    pendingSelectNewestRef.current = true;
    const isSketchTarget = createTargetKey === 'sketch';
    const isBatchTarget = createTargetKey === ALL_PROTOTYPE_TARGET_KEY;
    if (isSketchTarget) {
      if (filterStage === 'prototype') setFilterStage('all');
      if (filterFilePath !== 'all') setFilterFilePath('all');
    } else {
      if (filterStage === 'sketch') setFilterStage('all');
      if (
        filterFilePath !== 'all' &&
        (isBatchTarget || filterFilePath !== createTargetKey.replace(/^file:/, ''))
      ) {
        setFilterFilePath('all');
      }
    }
    if (filterBranch !== 'all') setFilterBranch('all');
    if (filterAuthor !== 'all') setFilterAuthor('all');
    if (onlyPinned && !createPinned) setOnlyPinned(false);
    if (searchQuery) setSearchQuery('');
    const payload: CreateVersionSnapshotInput = isSketchTarget
      ? {
          kind: 'excalidraw_scene',
          filePath: 'sketch.excalidraw.json',
          label: createLabel.trim(),
          note: createNote.trim() || undefined,
          pinned: createPinned,
        }
      : isBatchTarget
        ? {
            kind: 'prototype_batch',
            filePaths: liveFilePaths,
            label: createLabel.trim(),
            note: createNote.trim() || undefined,
            pinned: createPinned,
          }
        : {
            kind: 'prototype_html',
            filePath: createTargetKey.replace(/^file:/, ''),
            label: createLabel.trim(),
            note: createNote.trim() || undefined,
            pinned: createPinned,
          };
    setCreateOpen(false);
    runGuardedWrite(() => onCreateSnapshot(payload), {
      onSettled: (ok) => {
        if (!ok) {
          pendingSelectNewestRef.current = false;
        }
      },
    });
  };

  const openForkPopover = () => {
    if (!canWriteProject || !selectedVer) return;
    const suggested = suggestNextBranchName(graph.branches, locale);
    const baseLabel = localizeSystemVersionLabel(selectedVer.label, locale);
    setForkBranchDraft(suggested);
    setForkLabelDraft(isEn ? `${baseLabel} (${suggested})` : `${baseLabel}（${suggested}）`);
    setForkSwitchCanvas(!agentBusy);
    setCreateOpen(false);
    setMoreMenuOpen(false);
    setEnvPopoverOpen(false);
    setForkOpen(true);
  };

  const handleConfirmFork = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWriteProject || actionBusy || !selectedVer || selectedVer.contentOmitted) return;
    const cleanBranch = forkBranchDraft.trim() || suggestNextBranchName(graph.branches, locale);
    const baseLabel = localizeSystemVersionLabel(selectedVer.label, locale);
    const cleanLabel =
      forkLabelDraft.trim() ||
      (isEn ? `${baseLabel} (${cleanBranch})` : `${baseLabel}（${cleanBranch}）`);
    const willSwitchCanvas = forkSwitchCanvas && !agentBusy;
    if (!willSwitchCanvas) {
      pendingSelectNewestRef.current = true;
      ensureVersionVisibleInFilters({
        ...selectedVer,
        branchName: cleanBranch,
        pinned: false,
        createdByUserId: currentUserId,
        createdByName: undefined,
      });
      if (filterAuthor !== 'all' && (!currentUserId || filterAuthor !== `uid:${currentUserId}`)) {
        setFilterAuthor('all');
      }
    }
    const targetVer = selectedVer;
    setForkOpen(false);
    runGuardedWrite(
      () =>
        onFork(targetVer, {
          branchName: cleanBranch,
          label: cleanLabel,
          switchToCanvas: willSwitchCanvas,
        }),
      {
        onSettled: (ok) => {
          if (!ok) {
            pendingSelectNewestRef.current = false;
          } else if (willSwitchCanvas) {
            onClose();
          }
        },
      }
    );
  };

  const canCreateAnySnapshot = !hydrating && (hasLiveSketch || liveFilePaths.length > 0);
  const isVisualCompareMode =
    viewMode === 'split' || viewMode === 'slider' || viewMode === 'overlay';

  const defaultThemePolarity = getTweaksThemePolarity(tweaks);
  const isEnvNonDefault =
    viewport !== 'desktop' ||
    previewViewState !== 'populated' ||
    previewThemePolarity !== defaultThemePolarity;

  const envSummaryChips: string[] = [];
  if (viewport === 'tablet') envSummaryChips.push(tx('平板', 'Tablet'));
  else if (viewport === 'mobile') envSummaryChips.push(tx('手机', 'Mobile'));
  if (previewViewState !== 'populated') {
    const stLabel = PREVIEW_STATE_OPTIONS.find((s) => s.id === previewViewState)?.label;
    if (stLabel) envSummaryChips.push(t(stLabel));
  }
  if (previewThemePolarity !== defaultThemePolarity) {
    const thLabel = PREVIEW_THEME_OPTIONS.find((th) => th.id === previewThemePolarity)?.label;
    if (thLabel) envSummaryChips.push(t(thLabel));
  }

  return localizeNode(
    <div
      data-hidesign-fullscreen-overlay="versions"
      className="od-safe-modal-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-2 sm:p-4"
      onClick={onClose}
    >
      <div
        ref={dialogShellRef}
        role="dialog"
        aria-modal="true"
        aria-label="版本树与快照工作台"
        onClick={(e) => e.stopPropagation()}
        className="od-version-modal-h relative flex h-[calc(100vh-16px)] w-full max-w-[1380px] flex-col overflow-hidden rounded-[12px] border border-black/[0.14] bg-white shadow-[0_24px_64px_rgba(24,23,21,0.22)] sm:h-[calc(100vh-36px)]"
      >
        {/* ================================================================
            TOP STUDIO HEADER
           ================================================================ */}
        <header
          data-hidesign-overlay-top-region="versions-header"
          className="relative flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-black/[0.08] bg-[#fcfbf9] px-4 py-2"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="grid h-7 w-7 shrink-0 place-items-center rounded-[7px] border border-black/[0.08] bg-white text-[#181715]">
              <GitBranch className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="studio-title truncate text-[14px] font-medium text-[#181715]">
                  版本树与快照
                </h2>
                <InfoTip
                  align="start"
                  label="版本树说明"
                  content={
                    canWriteProject
                      ? '默认开启单版大图交互预览；按需开启并排/滑块对比或派生新方案，恢复前自动备份当前画布。快捷键 ↑/↓ 切换节点。'
                      : '当前角色为只读权限，支持单版交互预览、并排/滑块对比与源码浏览；如需恢复或派生新方案请联系编辑者或管理员。快捷键 ↑/↓ 切换节点。'
                  }
                />
                <span
                  data-versions-header-stats="true"
                  className="shrink-0 whitespace-nowrap rounded-[5px] bg-[#f4f3ef] px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-[#57554e]"
                >
                  {isEn
                    ? `${graph.totalCount} ${graph.totalCount === 1 ? 'snapshot' : 'snapshots'}${
                        graph.hasCustomBranches ? ` · ${1 + graph.customBranchCount} branches` : ''
                      }${liveFilePaths.length > 1 ? ` · ${liveFilePaths.length} screens` : ''}`
                    : `${graph.totalCount} 快照${
                        graph.hasCustomBranches ? ` · ${1 + graph.customBranchCount} 分支` : ''
                      }${liveFilePaths.length > 1 ? ` · ${liveFilePaths.length} 页` : ''}`}
                </span>
                {!canWriteProject && (
                  <span
                    data-versions-readonly-badge="true"
                    className="shrink-0 whitespace-nowrap rounded-[5px] border border-black/[0.08] bg-white px-1.5 py-0.5 text-[10.5px] font-medium text-[#68665f]"
                    title="当前角色为只读权限，可浏览版本树、预览与对比历史快照，但不可创建、修改、删除或恢复版本"
                  >
                    只读对比
                  </span>
                )}
              </div>
              <p className="hidden truncate text-[11px] text-[#8a8880] sm:block">
                <RawText>{projectName}</RawText>
              </p>
            </div>
          </div>

          {/* Mobile/Tablet Pane Switcher (< lg) */}
          <div className="inline-flex gap-0.5 rounded-[7px] bg-[#f4f3ef] p-[2px] text-[11.5px] lg:hidden">
            <button
              type="button"
              onClick={() => setMobileTab('tree')}
              className={`whitespace-nowrap rounded-[5px] px-2.5 py-1 transition ${
                mobileTab === 'tree'
                  ? 'bg-white font-medium text-[#181715] shadow-xs'
                  : 'text-[#68665f]'
              }`}
            >
              版本树 ({graph.filteredCount})
            </button>
            <button
              type="button"
              onClick={() => setMobileTab('stage')}
              className={`whitespace-nowrap rounded-[5px] px-2.5 py-1 transition ${
                mobileTab === 'stage'
                  ? 'bg-white font-medium text-[#181715] shadow-xs'
                  : 'text-[#68665f]'
              }`}
            >
              预览与对比
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {onRefreshVersions && (
              <button
                type="button"
                data-versions-refresh-btn="true"
                disabled={refreshingVersions}
                onClick={() => {
                  void onRefreshVersions();
                }}
                className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] border border-black/[0.08] bg-white text-[#68665f] transition hover:border-black/[0.2] hover:text-[#181715] disabled:opacity-50"
                title="同步最新快照与画布状态"
                aria-label="同步最新快照"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${refreshingVersions ? 'animate-spin' : ''}`}
                />
              </button>
            )}
            {onCreateSnapshot && canCreateAnySnapshot && (
              <button
                type="button"
                data-save-snapshot-btn={unsavedArtifactKeys.length > 0 ? 'dirty' : 'clean'}
                onClick={() => openCreatePopover()}
                className={`inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-[7px] px-2.5 text-[11.5px] font-medium transition ${
                  unsavedArtifactKeys.length > 0
                    ? 'bg-[#181715] text-white hover:bg-[#2e2c29]'
                    : 'border border-black/[0.14] bg-white text-[#181715] hover:border-black/[0.28] hover:bg-[#faf9f6]'
                }`}
              >
                <Camera className="h-3.5 w-3.5" />
                <span>保存当前快照</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-[6px] p-1.5 text-[#8a8880] transition hover:bg-black/[0.05] hover:text-[#181715]"
              aria-label="关闭版本树"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Create Named Milestone Snapshot Popover */}
          {createOpen && (
            <form
              ref={createPopoverRef}
              onSubmit={handleConfirmCreateSnapshot}
              className="thin-scroll absolute top-full right-2 z-40 mt-1.5 w-[336px] max-w-[calc(100vw-32px)] overflow-y-auto rounded-[10px] border border-black/[0.14] bg-white p-3.5 text-[12px] shadow-[0_16px_42px_rgba(24,23,21,0.18)] sm:right-4"
            >
              <div className="flex items-center justify-between border-b border-black/[0.06] pb-2">
                <span className="font-medium text-[#181715]">保存当前画布快照</span>
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="rounded p-0.5 text-[#8a8880] hover:bg-black/[0.05]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="mt-2.5 space-y-2.5">
                <label className="block">
                  <span className="text-[11px] text-[#68665f]">快照对象</span>
                  <StudioSelect
                    size="md"
                    wrapperClassName="mt-1 w-full"
                    value={createTargetKey}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCreateTargetKey(val);
                      setCreateLabel(formatCreateLabelForTarget(val));
                    }}
                    className="rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] transition focus-within:border-black/[0.3] focus-within:bg-white"
                  >
                    {liveFilePaths.length > 1 && (
                      <option value={ALL_PROTOTYPE_TARGET_KEY}>
                        全部原型页面（共 {liveFilePaths.length} 页）
                      </option>
                    )}
                    {liveFilePaths.map((fp) => {
                      const scr = screenByPath.get(fp);
                      const codePrefix = scr?.code ? `${scr.code} ` : '';
                      const entrySuffix =
                        isMultiPageProject && fp === entryFilePath
                          ? tx('（入口）', ' (Entry)')
                          : '';
                      return (
                        <option key={fp} value={`file:${fp}`}>
                          {tx('原型页面：', 'Screen: ')}
                          <RawText>{`${codePrefix}${formatScreenCompact(fp)}`}</RawText>
                          {entrySuffix}
                        </option>
                      );
                    })}
                    {hasLiveSketch && <option value="sketch">草图画布：sketch.excalidraw.json</option>}
                  </StudioSelect>
                </label>

                <label className="block">
                  <span className="text-[11px] text-[#68665f]">快照名称</span>
                  <input
                    autoFocus
                    value={createLabel}
                    onChange={(e) => setCreateLabel(e.target.value)}
                    placeholder="例如：首屏排版定稿 / 评审前留档"
                    className="mt-1 w-full rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3] focus:bg-white"
                  />
                </label>

                <label className="block">
                  <span className="text-[11px] text-[#68665f]">备注说明（可选）</span>
                  <input
                    value={createNote}
                    onChange={(e) => setCreateNote(e.target.value)}
                    placeholder="记录本次版本意图或改动重点"
                    className="mt-1 w-full rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3] focus:bg-white"
                  />
                </label>

                <div className="flex items-center gap-1.5 text-[11.5px] text-[#3a3935]">
                  <label className="inline-flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={createPinned}
                      onChange={(e) => setCreatePinned(e.target.checked)}
                      className="accent-[#181715]"
                    />
                    <span>标记为里程碑</span>
                  </label>
                  <InfoTip
                    size="xs"
                    label="里程碑说明"
                    content="里程碑节点始终置显，不会被过程微调聚合折叠。"
                  />
                </div>
              </div>
              <div className="mt-3 flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="rounded-[6px] px-2.5 py-1 text-[11.5px] text-[#68665f] hover:bg-black/[0.04]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={!createLabel.trim()}
                  className="rounded-[6px] bg-[#181715] px-3 py-1 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
                >
                  保存快照
                </button>
              </div>
            </form>
          )}
        </header>

        {/* ================================================================
            TWO-PANE BODY (LEFT VERSION TIMELINE + RIGHT 2-LAYER VISUAL STAGE)
           ================================================================ */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* LEFT PANE: INTERACTIVE VERSION TIMELINE & BATCH TREE */}
          <aside
            className={`${
              mobileTab === 'tree' ? 'flex w-full' : 'hidden'
            } min-h-0 shrink-0 flex-col border-black/[0.08] bg-[#fcfbf9] lg:flex lg:w-[336px] lg:border-r xl:w-[356px]`}
          >
            {/* Unsaved Live Canvas Notice */}
            {unsavedArtifactKeys.length > 0 && onCreateSnapshot && canCreateAnySnapshot && (
              <div
                data-unsaved-artifact-banner="true"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf5f0] px-3 py-2 text-[11.5px]"
              >
                <div
                  className="flex min-w-0 items-center gap-1.5 text-[#3a3935]"
                  data-i18n-raw="true"
                  title={
                    unsavedBannerTitle
                      ? isEn
                        ? `Unsaved: ${unsavedBannerTitle}`
                        : `未归档项：${unsavedBannerTitle}`
                      : undefined
                  }
                >
                  <span className="h-2 w-2 shrink-0 rounded-full bg-[#b84a27]" />
                  <span className="truncate">
                    <RawText>{unsavedBannerText}</RawText>
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => openCreatePopover(primaryUnsavedKey || undefined)}
                  className="shrink-0 whitespace-nowrap rounded-[5px] border border-[#b84a27]/30 bg-white px-2 py-0.5 text-[10.5px] font-medium text-[#b84a27] hover:bg-[#b84a27] hover:text-white"
                >
                  立即留档
                </button>
              </div>
            )}

            {/* Filter & Search Controls */}
            <div
              data-version-filter-bar="true"
              className="shrink-0 space-y-2 border-b border-black/[0.06] bg-white px-3 py-2.5"
            >
              {/* Search Box */}
              <div className="flex items-center gap-1.5 rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 focus-within:border-black/[0.28] focus-within:bg-white">
                <Search className="h-3.5 w-3.5 shrink-0 text-[#8a8880]" />
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={
                    graph.authors.length > 0
                      ? '搜索快照名称、页面、方案或成员...'
                      : '搜索快照名称、页面标题或文件名...'
                  }
                  className="min-w-0 flex-1 bg-transparent text-[11.5px] text-[#181715] placeholder:text-[#9c9a92] outline-none"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="清空搜索"
                    className="rounded p-0.5 text-[#8a8880] hover:text-[#181715]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>

              {/* Stage Tabs + Page & Custom Branch Filters */}
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <div
                  role="group"
                  aria-label="按内容阶段筛选"
                  className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-[6px] bg-[#f4f3ef] p-[2px]"
                >
                  {(
                    [
                      { id: 'all', label: '全部' },
                      { id: 'prototype', label: '原型' },
                      { id: 'sketch', label: '草图' },
                    ] as const
                  ).map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      aria-pressed={effectiveFilters.filterStage === st.id}
                      onClick={() => applyFilterAction({ type: 'stage', stage: st.id })}
                      className={`inline-flex h-full items-center whitespace-nowrap rounded-[4px] px-2 transition ${
                        effectiveFilters.filterStage === st.id
                          ? 'bg-white font-medium text-[#181715] shadow-xs'
                          : 'text-[#68665f] hover:text-[#181715]'
                      }`}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>

                {graph.filePaths.length > 1 && effectiveFilters.filterStage !== 'sketch' && (
                  <StudioSelect
                    size="xs"
                    wrapperClassName="min-w-0 max-w-[168px]"
                    value={effectiveFilters.filterFilePath}
                    title={
                      effectiveFilters.filterFilePath === 'all'
                        ? isEn
                          ? `All Screens (${graph.filePaths.length})`
                          : `全部页面 (${graph.filePaths.length})`
                        : `${formatScreenCompact(effectiveFilters.filterFilePath)}${!currentFiles[effectiveFilters.filterFilePath]?.trim() ? (isEn ? ' (Removed)' : ' (已移除)') : ''}`
                    }
                    onChange={(e) =>
                      applyFilterAction({ type: 'filePath', filePath: e.target.value })
                    }
                    aria-label="按页面筛选"
                    className={`h-6 rounded-[6px] border px-2 text-[11px] transition focus-within:border-black/[0.25] ${
                      effectiveFilters.filterFilePath !== 'all'
                        ? 'border-[#181715]/25 bg-[#f4f3ef] font-medium text-[#181715]'
                        : 'border-black/[0.09] bg-[#faf9f6] text-[#3a3935]'
                    }`}
                  >
                    <option value="all">全部页面 ({graph.filePaths.length})</option>
                    {graph.filePaths.map((fp) => {
                      const isRemoved = !currentFiles[fp]?.trim();
                      return (
                        <option key={fp} value={fp}>
                          <RawText>{formatScreenCompact(fp)}</RawText>
                          {isRemoved ? tx(' (已移除)', ' (Removed)') : ''}
                        </option>
                      );
                    })}
                  </StudioSelect>
                )}

                {(graph.hasCustomBranches || effectiveFilters.filterBranch !== 'all') &&
                  graph.branches.length > 1 && (
                    <StudioSelect
                      size="xs"
                      wrapperClassName="min-w-0 max-w-[148px]"
                      value={effectiveFilters.filterBranch}
                      title={
                        effectiveFilters.filterBranch === 'all'
                          ? tx('全部分支', 'All Branches')
                          : getBranchDisplayLabel(effectiveFilters.filterBranch, locale)
                      }
                      onChange={(e) => applyFilterAction({ type: 'branch', branch: e.target.value })}
                      aria-label="按分支筛选"
                      className={`h-6 rounded-[6px] border px-2 text-[11px] transition focus-within:border-black/[0.25] ${
                        effectiveFilters.filterBranch !== 'all'
                          ? 'border-[#181715]/25 bg-[#f4f3ef] font-medium text-[#181715]'
                          : 'border-black/[0.09] bg-[#faf9f6] text-[#3a3935]'
                      }`}
                    >
                      <option value="all">全部分支</option>
                      {graph.branches.map((br) => (
                        <option key={br} value={br}>
                          <RawText>{getBranchDisplayLabel(br, locale)}</RawText>
                        </option>
                      ))}
                    </StudioSelect>
                  )}

                {graph.authors.length > 1 && (
                  <StudioSelect
                    size="xs"
                    wrapperClassName="min-w-0 max-w-[152px]"
                    value={effectiveFilters.filterAuthor}
                    title={
                      effectiveFilters.filterAuthor === 'all'
                        ? isEn
                          ? `All Members (${graph.authors.length})`
                          : `全部成员 (${graph.authors.length})`
                        : formatCollaboratorDisplayName(
                            graph.authors.find((a) => a.key === effectiveFilters.filterAuthor)?.name,
                            locale
                          ) || tx('按作者筛选', 'Filter by author')
                    }
                    onChange={(e) => applyFilterAction({ type: 'author', author: e.target.value })}
                    aria-label="按作者筛选"
                    className={`h-6 rounded-[6px] border px-2 text-[11px] transition focus-within:border-black/[0.25] ${
                      effectiveFilters.filterAuthor !== 'all'
                        ? 'border-[#181715]/25 bg-[#f4f3ef] font-medium text-[#181715]'
                        : 'border-black/[0.09] bg-[#faf9f6] text-[#3a3935]'
                    }`}
                  >
                    <option value="all">全部成员 ({graph.authors.length})</option>
                    {graph.authors.map((a) => (
                      <option key={a.key} value={a.key}>
                        <RawText>{formatCollaboratorDisplayName(a.name, locale)}</RawText>
                        {currentUserId && a.userId === currentUserId ? tx(' (我)', ' (Me)') : ''} ({a.count})
                      </option>
                    ))}
                  </StudioSelect>
                )}
              </div>

              {/* Toggle Chips: Milestones / Collapse Micro-Edits / Hide Backups */}
              {(graph.pinnedCount > 0 ||
                effectiveFilters.onlyPinned ||
                effectiveFilters.showCollapseChip ||
                graph.backupCount > 0) && (
                <div
                  data-version-chip-row="true"
                  className="flex flex-wrap items-center gap-1.5 text-[10.5px]"
                >
                  {(graph.pinnedCount > 0 || effectiveFilters.onlyPinned) && (
                    <button
                      type="button"
                      aria-pressed={effectiveFilters.onlyPinned}
                      onClick={() => setOnlyPinned((v) => !v)}
                      className={`inline-flex items-center gap-1 rounded-[5px] border px-1.5 py-0.5 transition ${
                        effectiveFilters.onlyPinned
                          ? 'border-[#b84a27] bg-[#b84a27]/10 font-medium text-[#b84a27]'
                          : 'border-black/[0.08] bg-[#faf9f6] text-[#68665f] hover:text-[#181715]'
                      }`}
                    >
                      <Bookmark className="h-2.5 w-2.5" />
                      <span>里程碑 ({graph.pinnedCount})</span>
                    </button>
                  )}
                  {effectiveFilters.showCollapseChip && (
                    <button
                      type="button"
                      aria-pressed={effectiveFilters.collapseMicroEdits}
                      onClick={() => {
                        setCollapseMicroEdits(!effectiveFilters.collapseMicroEdits);
                        setExpandedBurstIds(new Set());
                      }}
                      className={`rounded-[5px] border px-1.5 py-0.5 transition ${
                        effectiveFilters.collapseMicroEdits
                          ? 'border-[#181715]/30 bg-[#f4f3ef] font-medium text-[#181715]'
                          : 'border-black/[0.08] bg-[#faf9f6] text-[#68665f] hover:text-[#181715]'
                      }`}
                    >
                      {effectiveFilters.collapseMicroEdits ? '已聚合微调' : '聚合连续微调'}
                    </button>
                  )}
                  {graph.backupCount > 0 && (
                    <button
                      type="button"
                      aria-pressed={effectiveFilters.hideBackups}
                      onClick={() => applyFilterAction({ type: 'toggleHideBackups' })}
                      className={`rounded-[5px] border px-1.5 py-0.5 transition ${
                        effectiveFilters.hideBackups
                          ? 'border-[#181715]/30 bg-[#f4f3ef] font-medium text-[#181715]'
                          : 'border-black/[0.08] bg-[#faf9f6] text-[#68665f] hover:text-[#181715]'
                      }`}
                    >
                      {effectiveFilters.hideBackups
                        ? `已隐藏备份 (${graph.backupCount})`
                        : `隐藏自动备份 (${graph.backupCount})`}
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Commit Timeline & Batch List */}
            <div ref={treeListRef} className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
              {hydrating && versions.length === 0 ? (
                <div className="mx-1 mt-4 rounded-[9px] border border-dashed border-black/[0.12] bg-white p-6 text-center text-[12px] text-[#68665f]">
                  正在加载版本历史...
                </div>
              ) : graph.rows.length === 0 ? (
                <div className="mx-1 mt-4 rounded-[9px] border border-dashed border-black/[0.12] bg-white p-6 text-center text-[12px] text-[#68665f]">
                  {versions.length === 0 ? (
                    <>
                      <div className="flex items-center justify-center gap-1 font-medium text-[#181715]">
                        <span>暂无快照</span>
                        <InfoTip
                          size="xs"
                          label="快照记录说明"
                          content={
                            canWriteProject
                              ? '生成页面、直改源码或保存草图时会自动记录节点，也可随时手动留档。'
                              : '团队成员生成页面、直改源码或保存草图时会自动记录历史快照，可在此浏览与对比。'
                          }
                        />
                      </div>
                      {onCreateSnapshot && canCreateAnySnapshot && (
                        <div>
                          <button
                            type="button"
                            onClick={() => openCreatePopover()}
                            className="mt-3 inline-flex items-center gap-1.5 rounded-[7px] bg-[#181715] px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29]"
                          >
                            <Camera className="h-3.5 w-3.5" />
                            <span>保存当前画布为首个快照</span>
                          </button>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div>没有符合当前筛选条件的快照</div>
                      <button
                        type="button"
                        onClick={() => {
                          setFilterStage('all');
                          setFilterFilePath('all');
                          setFilterBranch('all');
                          setFilterAuthor('all');
                          setOnlyPinned(false);
                          setHideBackups(false);
                          setSearchQuery('');
                        }}
                        className="mt-2 text-[11.5px] font-medium text-[#181715] underline"
                      >
                        重置全部筛选
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <div>
                  {graph.rows.map((row) => {
                    // 1. Collapsed Micro-Edit Burst Row
                    if (row.kind === 'burst') {
                      const oldestTs = formatVersionTimestamp(
                        row.versions[row.versions.length - 1].createdAt,
                        locale
                      );
                      const newestTs = formatVersionTimestamp(row.versions[0].createdAt, locale);
                      const burstRangeTs = formatVersionTimestampRange(
                        row.versions[row.versions.length - 1].createdAt,
                        row.versions[0].createdAt,
                        locale
                      );
                      const burstDisplayTime =
                        burstRangeTs.relative || `${oldestTs.relative} ~ ${newestTs.relative}`;
                      const burstAuthorDisplay = row.versions[0]?.createdByName
                        ? formatCollaboratorDisplayName(row.versions[0].createdByName, locale)
                        : '';
                      const burstPageTitle =
                        row.stage === 'sketch'
                          ? tx('草图', 'Sketch')
                          : getScreenDisplayTitle(row.filePath);
                      const isBurstSelected = Boolean(
                        selectedVerId && row.versions.some((bv) => bv.id === selectedVerId)
                      );
                      const containsCompareA =
                        viewMode !== 'preview' &&
                        Boolean(
                          effectiveCompareLeftId &&
                            row.versions.some((bv) => bv.id === effectiveCompareLeftId)
                        );
                      const containsCompareB =
                        viewMode !== 'preview' &&
                        Boolean(
                          effectiveCompareRightId &&
                            row.versions.some((bv) => bv.id === effectiveCompareRightId)
                        );

                      return (
                        <div
                          key={row.id}
                          data-burst-id={row.id}
                          data-selected-row={isBurstSelected ? 'true' : undefined}
                          className="flex items-stretch"
                        >
                          <TreeRailCell row={row} maxLanes={graph.maxLanes} selected={isBurstSelected} />
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedBurstIds((prev) => {
                                const next = new Set(prev);
                                next.add(row.id);
                                return next;
                              })
                            }
                            className="my-0.5 flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[7px] border border-dashed border-black/[0.1] bg-white/70 px-2.5 py-2 text-left text-[11px] text-[#68665f] transition-colors [contain:layout_style_paint] hover:border-black/[0.24] hover:bg-white hover:text-[#181715]"
                          >
                            <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#8a8880]" />
                              <span className="min-w-0 truncate font-medium">
                                {isEn ? (
                                  <>
                                    Expand {row.versions.length} micro-edits on &ldquo;
                                    <RawText>{burstPageTitle}</RawText>&rdquo;
                                    {burstAuthorDisplay ? (
                                      <>
                                        {' · '}
                                        <RawText>{burstAuthorDisplay}</RawText>
                                      </>
                                    ) : null}
                                  </>
                                ) : (
                                  <>
                                    展开「<RawText>{burstPageTitle}</RawText>」{row.versions.length} 次过程微调
                                    {burstAuthorDisplay ? ` · ${burstAuthorDisplay}` : ''}
                                  </>
                                )}
                              </span>
                              {containsCompareA && (
                                <span
                                  data-burst-compare-badge="A"
                                  className="shrink-0 whitespace-nowrap rounded bg-[#b84a27]/12 px-1 py-px text-[9.5px] font-medium text-[#b84a27]"
                                >
                                  含基准 A
                                </span>
                              )}
                              {containsCompareB && (
                                <span
                                  data-burst-compare-badge="B"
                                  className="shrink-0 whitespace-nowrap rounded bg-emerald-100 px-1 py-px text-[9.5px] font-medium text-emerald-800"
                                >
                                  含对比 B
                                </span>
                              )}
                            </span>
                            <span
                              className="shrink-0 whitespace-nowrap font-mono text-[10px] tabular-nums text-[#8a8880]"
                              title={burstRangeTs.exact}
                            >
                              {burstDisplayTime}
                            </span>
                          </button>
                        </div>
                      );
                    }

                    // 2. Multi-Page Batch Group Card (in `全部页面` view)
                    if (row.kind === 'group') {
                      const isGroupSelected = Boolean(
                        selectedVerId && row.versions.some((m) => m.id === selectedVerId)
                      );
                      const preferredMember = pickPreferredGroupMember(row.versions);
                      const hasActiveCanvasInGroup = Boolean(
                        graph.activeCanvasVersionId &&
                          row.versions.some((m) => m.id === graph.activeCanvasVersionId)
                      );
                      const isGroupCompareA =
                        viewMode !== 'preview' &&
                        Boolean(
                          effectiveCompareLeftId &&
                            row.versions.some((m) => m.id === effectiveCompareLeftId)
                        );
                      const isGroupCompareB =
                        viewMode !== 'preview' &&
                        Boolean(
                          effectiveCompareRightId &&
                            row.versions.some((m) => m.id === effectiveCompareRightId)
                        );
                      const ts = formatVersionTimestamp(row.versions[0].createdAt, locale);
                      const groupAuthor = row.versions.find((m) => m.createdByName)?.createdByName;
                      const groupAuthorId = row.versions.find((m) => m.createdByUserId)?.createdByUserId;
                      const showGroupBranchBadge =
                        graph.hasCustomBranches &&
                        isCustomVersionBranch(preferredMember.branchName);

                      return (
                        <div
                          key={row.id}
                          data-ver-id={preferredMember.id}
                          data-version-batch-card={row.groupId}
                          data-selected-row={isGroupSelected ? 'true' : undefined}
                          className="group flex items-stretch"
                        >
                          <TreeRailCell
                            row={row}
                            maxLanes={graph.maxLanes}
                            selected={isGroupSelected}
                          />
                          <div
                            role="button"
                            tabIndex={0}
                            onClick={() => {
                              selectVersionSmart(preferredMember);
                              setMobileTab('stage');
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                selectVersionSmart(preferredMember);
                                setMobileTab('stage');
                              }
                            }}
                            className={`my-0.5 min-w-0 flex-1 cursor-pointer rounded-[8px] border px-2.5 py-2 transition-colors [contain:layout_style_paint] ${
                              isGroupSelected
                                ? 'border-[#181715] bg-white shadow-[0_2px_10px_rgba(24,23,21,0.08)]'
                                : 'border-transparent bg-transparent hover:border-black/[0.09] hover:bg-white/90'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-1.5">
                              <div className="line-clamp-2 min-w-0 text-[12px] font-medium leading-[1.4] text-[#181715]">
                                <RawText>{localizeSystemVersionLabel(row.groupLabel, locale)}</RawText>
                              </div>
                              <div className="flex shrink-0 items-center gap-1 pt-0.5">
                                {row.hasPinnedMember && (
                                  <span className="text-[#b84a27]" title="含里程碑标记页面">
                                    <Bookmark className="h-3 w-3 fill-current" />
                                  </span>
                                )}
                                {isGroupCompareA && (
                                  <span className="rounded bg-[#b84a27]/12 px-1 py-px font-mono text-[9.5px] font-semibold text-[#b84a27]">
                                    A
                                  </span>
                                )}
                                {isGroupCompareB && (
                                  <span className="rounded bg-emerald-100 px-1 py-px font-mono text-[9.5px] font-semibold text-emerald-800">
                                    B
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px]">
                              {showGroupBranchBadge && (
                                <span
                                  className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-px font-medium"
                                  style={{
                                    backgroundColor: buildBranchTintBackground(
                                      getBranchColor(preferredMember.branchName)
                                    ),
                                    color: resolveBranchUiColor(
                                      getBranchColor(preferredMember.branchName)
                                    ),
                                  }}
                                >
                                  <RawText>
                                    {getBranchDisplayLabel(preferredMember.branchName, locale)}
                                  </RawText>
                                </span>
                              )}
                              <span className="inline-flex items-center gap-1 rounded-[4px] bg-[#f4f3ef] px-1.5 py-px font-medium text-[#3a3935]">
                                <Layers className="h-2.5 w-2.5 shrink-0 text-[#68665f]" />
                                <span>包含 {row.versions.length} 个页面</span>
                              </span>
                              {hasActiveCanvasInGroup && (
                                <span
                                  data-active-canvas-badge="true"
                                  className="inline-flex items-center gap-1 rounded-[4px] bg-emerald-50 px-1.5 py-px font-medium text-[#15803d]"
                                >
                                  <span className="h-1.5 w-1.5 rounded-full bg-[#15803d]" />
                                  当前画布
                                </span>
                              )}
                            </div>

                            {/* Compact per-page pills for instant 1-click page inspection inside batch */}
                            <div className="mt-1.5 flex flex-wrap items-center gap-1">
                              {row.versions.map((member) => {
                                const memberActive = member.id === selectedVerId;
                                const memberMeta = graph.metaById.get(member.id);
                                return (
                                  <button
                                    key={member.id}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      selectVersionSmart(member);
                                      setMobileTab('stage');
                                    }}
                                    data-i18n-raw="true"
                                    title={formatScreenCompact(member.filePath)}
                                    className={`inline-flex max-w-[128px] items-center gap-1 truncate rounded-[4px] border px-1.5 py-px text-[10px] transition ${
                                      memberActive
                                        ? 'border-[#181715] bg-[#181715] font-medium text-white'
                                        : 'border-black/[0.08] bg-[#faf9f6] text-[#57554e] hover:border-black/[0.22] hover:bg-white hover:text-[#181715]'
                                    }`}
                                  >
                                    <span className="truncate">
                                      <RawText>{getScreenDisplayTitle(member.filePath)}</RawText>
                                    </span>
                                    {memberMeta?.isRemovedFromLive && (
                                      <span
                                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                          memberActive ? 'bg-amber-300' : 'bg-amber-500'
                                        }`}
                                      />
                                    )}
                                  </button>
                                );
                              })}
                            </div>

                            <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-[#8a8880]">
                              <span className="min-w-0 truncate font-mono tabular-nums" title={ts.exact}>
                                {ts.relative}
                                {groupAuthor ? (
                                  <span
                                    data-version-author={groupAuthor}
                                    className="ml-1 font-sans text-[#68665f]"
                                  >
                                    · <RawText>{formatCollaboratorDisplayName(groupAuthor, locale)}</RawText>
                                    {currentUserId && groupAuthorId === currentUserId
                                      ? tx(' (我)', ' (Me)')
                                      : ''}
                                  </span>
                                ) : null}
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    }

                    // 3. Single Version Card
                    const { meta } = row;
                    const v = meta.version;
                    const isSelected = v.id === selectedVerId;
                    const isActiveCanvas = v.id === graph.activeCanvasVersionId;
                    const isCompareA = effectiveCompareLeftId === v.id;
                    const isCompareB = effectiveCompareRightId === v.id;
                    const canSetCompareB =
                      selectedVer &&
                      selectedVer.id !== v.id &&
                      getArtifactVersionKey(selectedVer.kind, selectedVer.filePath) ===
                        getArtifactVersionKey(v.kind, v.filePath);
                    const ts = formatVersionTimestamp(v.createdAt, locale);
                    const branchColor = getBranchColor(v.branchName);
                    const showBranchBadge =
                      v.branchName !== 'sketch' &&
                      (graph.hasCustomBranches ||
                        v.branchName === 'backup' ||
                        v.branchName === 'manual-edit');

                    return (
                      <div
                        key={row.id}
                        data-ver-id={v.id}
                        data-selected-row={isSelected ? 'true' : undefined}
                        className="group flex items-stretch"
                      >
                        <TreeRailCell row={row} maxLanes={graph.maxLanes} selected={isSelected} />
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => {
                            selectVersionSmart(v);
                            setMobileTab('stage');
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              selectVersionSmart(v);
                              setMobileTab('stage');
                            }
                          }}
                          className={`my-0.5 min-w-0 flex-1 cursor-pointer rounded-[8px] border px-2.5 py-2 transition-colors [contain:layout_style_paint] ${
                            isSelected
                              ? 'border-[#181715] bg-white shadow-[0_2px_10px_rgba(24,23,21,0.08)]'
                              : 'border-transparent bg-transparent hover:border-black/[0.09] hover:bg-white/90'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-1.5">
                            <div className="line-clamp-2 min-w-0 text-[12px] font-medium leading-[1.4] text-[#181715]">
                              <RawText>{localizeSystemVersionLabel(v.label, locale)}</RawText>
                            </div>
                            <div className="flex shrink-0 items-center gap-1 pt-0.5">
                              {v.pinned && (
                                <span
                                  className="text-[#b84a27]"
                                  title="已标记为里程碑"
                                >
                                  <Bookmark className="h-3 w-3 fill-current" />
                                </span>
                              )}
                              {isCompareA && viewMode !== 'preview' && (
                                <span className="rounded bg-[#b84a27]/12 px-1 py-px font-mono text-[9.5px] font-semibold text-[#b84a27]">
                                  A
                                </span>
                              )}
                              {isCompareB && viewMode !== 'preview' && (
                                <span className="rounded bg-emerald-100 px-1 py-px font-mono text-[9.5px] font-semibold text-emerald-800">
                                  B
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px]">
                            {showBranchBadge && (
                              <span
                                className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-px font-medium"
                                style={{
                                  backgroundColor: buildBranchTintBackground(branchColor),
                                  color: resolveBranchUiColor(branchColor),
                                }}
                              >
                                <RawText>{getBranchDisplayLabel(v.branchName, locale)}</RawText>
                              </span>
                            )}
                            <span
                              className="max-w-[165px] truncate text-[#68665f]"
                              data-i18n-raw={v.kind !== 'excalidraw_scene' ? 'true' : undefined}
                              title={
                                v.kind !== 'excalidraw_scene'
                                  ? formatScreenCompact(v.filePath)
                                  : v.filePath
                              }
                            >
                              {v.kind === 'excalidraw_scene' ? (
                                showBranchBadge && v.branchName === 'sketch'
                                  ? `${meta.sketchElementCount ?? 0} 元素`
                                  : `草图 · ${meta.sketchElementCount ?? 0} 元素`
                              ) : (
                                <RawText>{getScreenDisplayTitle(v.filePath)}</RawText>
                              )}
                            </span>
                            {v.kind !== 'excalidraw_scene' &&
                              isMultiPageProject &&
                              v.filePath === entryFilePath &&
                              !meta.isRemovedFromLive && (
                                <span className="rounded-[4px] border border-black/[0.08] bg-[#f4f3ef] px-1 py-px text-[9.5px] font-medium text-[#57554e]">
                                  入口
                                </span>
                              )}
                            {v.kind !== 'excalidraw_scene' && meta.isRemovedFromLive && (
                              <span
                                className="rounded-[4px] bg-amber-50 px-1.5 py-px font-medium text-amber-800"
                                title={
                                  canWriteProject
                                    ? '此页面当前已从画布移除，选中后可一键找回'
                                    : '此页面当前已从画布移除（只读权限仅支持查看与对比）'
                                }
                              >
                                已移除
                              </span>
                            )}
                            {isActiveCanvas && (
                              <span
                                data-active-canvas-badge="true"
                                className="inline-flex items-center gap-1 rounded-[4px] bg-emerald-50 px-1.5 py-px font-medium text-[#15803d]"
                              >
                                <span className="h-1.5 w-1.5 rounded-full bg-[#15803d]" />
                                当前画布
                              </span>
                            )}
                          </div>

                          <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-[#8a8880]">
                            <span className="min-w-0 truncate font-mono tabular-nums" title={ts.exact}>
                              {ts.relative}
                              {v.createdByName ? (
                                <span
                                  data-version-author={v.createdByName}
                                  className="ml-1 font-sans text-[#68665f]"
                                >
                                  · <RawText>{formatCollaboratorDisplayName(v.createdByName, locale)}</RawText>
                                  {currentUserId && v.createdByUserId === currentUserId
                                    ? tx(' (我)', ' (Me)')
                                    : ''}
                                </span>
                              ) : null}
                            </span>
                            {canSetCompareB && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const selIdx = versions.findIndex((x) => x.id === selectedVer.id);
                                  const otherIdx = versions.findIndex((x) => x.id === v.id);
                                  if (otherIdx >= 0 && selIdx >= 0 && otherIdx < selIdx) {
                                    setCompareLeftId(v.id);
                                    setCompareRightId(selectedVer.id);
                                  } else {
                                    setCompareLeftId(selectedVer.id);
                                    setCompareRightId(v.id);
                                  }
                                  setViewMode((curr) =>
                                    curr === 'preview'
                                      ? selectedKind === 'sketch'
                                        ? lastSketchCompareModeRef.current
                                        : lastProtoCompareModeRef.current
                                      : curr
                                  );
                                  setMobileTab('stage');
                                }}
                                className="od-hover-reveal whitespace-nowrap rounded-[4px] border border-black/[0.1] bg-white px-1.5 py-px text-[10px] text-[#57554e] opacity-0 transition hover:border-black/[0.28] hover:text-[#181715] group-hover:opacity-100 focus:opacity-100"
                                title="将此节点与当前选中节点进行视觉对比（按先后顺序排布 A → B）"
                              >
                                对比此版
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>

          {/* RIGHT PANE: SLIM 2-LAYER INSPECTOR & LARGE INTERACTIVE PREVIEW / DIFF STAGE */}
          <main
            className={`${
              mobileTab === 'stage' ? 'flex w-full' : 'hidden'
            } min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-white lg:flex`}
          >
            {!selectedVer ? (
              <div className="grid h-full place-items-center bg-[#fcfbf9] p-8 text-center">
                <div className="max-w-sm space-y-2">
                  <div className="mx-auto grid h-10 w-10 place-items-center rounded-[10px] border border-black/[0.08] bg-white text-[#57554e]">
                    <GitBranch className="h-5 w-5" />
                  </div>
                  <h3 className="studio-title text-[14px] font-medium text-[#181715]">
                    {hydrating && versions.length === 0
                      ? '正在加载版本历史...'
                      : versions.length === 0
                        ? '暂无快照'
                        : '选择左侧快照查看'}
                  </h3>
                  {!hydrating && versions.length === 0 && onCreateSnapshot && canCreateAnySnapshot && (
                    <button
                      type="button"
                      onClick={() => openCreatePopover()}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-[7px] bg-[#181715] px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29]"
                    >
                      <Camera className="h-3.5 w-3.5" />
                      <span>保存当前画布为首个快照</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <>
                {/* ============================================================
                    LAYER 1: SNAPSHOT INFO, COMPACT GROUP TABS & SINGLE PRIMARY CTA
                   ============================================================ */}
                <div
                  data-version-inspector-header="true"
                  className="relative shrink-0 border-b border-black/[0.07] bg-white px-4 py-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      {editingLabel && onUpdateVersion ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            const nextLabel = labelDraft.trim();
                            const nextBranch = branchDraft.trim();
                            if (nextLabel) {
                              onUpdateVersion(selectedVer.id, {
                                label: nextLabel,
                                ...(nextBranch ? { branchName: nextBranch } : {}),
                                note: noteDraft.trim(),
                              });
                            }
                            setEditingLabel(false);
                          }}
                          className="flex flex-wrap items-center gap-1.5"
                        >
                          <input
                            autoFocus
                            value={labelDraft}
                            onChange={(e) => setLabelDraft(e.target.value)}
                            placeholder="快照名称"
                            className="min-w-[160px] flex-1 rounded-[6px] border border-black/[0.22] bg-[#faf9f6] px-2 py-1 text-[12.5px] font-medium text-[#181715] outline-none focus:bg-white"
                          />
                          {(graph.hasCustomBranches || isCustomVersionBranch(selectedVer.branchName)) && (
                            <input
                              value={branchDraft}
                              onChange={(e) => setBranchDraft(e.target.value)}
                              placeholder="方案分支名"
                              className="w-32 rounded-[6px] border border-black/[0.12] bg-[#faf9f6] px-2 py-1 font-mono text-[11px] text-[#3a3935] outline-none focus:bg-white"
                              title="方案分支名称"
                            />
                          )}
                          <input
                            value={noteDraft}
                            onChange={(e) => setNoteDraft(e.target.value)}
                            placeholder="备注（可选）"
                            className="w-40 rounded-[6px] border border-black/[0.12] bg-[#faf9f6] px-2 py-1 text-[11.5px] text-[#3a3935] outline-none focus:bg-white"
                          />
                          <button
                            type="submit"
                            className="shrink-0 whitespace-nowrap rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#2e2c29]"
                          >
                            保存
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingLabel(false)}
                            className="shrink-0 whitespace-nowrap rounded-[6px] border border-transparent px-2 py-1 text-[11px] text-[#68665f] hover:bg-black/[0.04]"
                          >
                            取消
                          </button>
                        </form>
                      ) : (
                        <h3 className="truncate text-[13.5px] font-medium text-[#181715]">
                          <RawText>{localizeSystemVersionLabel(selectedVer.label, locale)}</RawText>
                        </h3>
                      )}

                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[#68665f]">
                        {selectedVer.branchName !== 'sketch' &&
                          (graph.hasCustomBranches ||
                            selectedVer.branchName === 'backup' ||
                            selectedVer.branchName === 'manual-edit') && (
                          <span
                            className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-px text-[10.5px] font-medium"
                            style={{
                              backgroundColor: buildBranchTintBackground(
                                getBranchColor(selectedVer.branchName)
                              ),
                              color: resolveBranchUiColor(
                                getBranchColor(selectedVer.branchName)
                              ),
                            }}
                          >
                            <RawText>{getBranchDisplayLabel(selectedVer.branchName, locale)}</RawText>
                          </span>
                        )}
                        <span
                          className="font-medium text-[#3a3935]"
                          data-i18n-raw={selectedKind !== 'sketch' ? 'true' : undefined}
                          title={
                            selectedKind === 'sketch'
                              ? selectedVer.filePath
                              : formatScreenCompact(selectedVer.filePath)
                          }
                        >
                          {selectedKind === 'sketch' ? (
                            '草图画布'
                          ) : (
                            <RawText>{getScreenDisplayTitle(selectedVer.filePath)}</RawText>
                          )}
                        </span>
                        {selectedKind === 'prototype' &&
                          isMultiPageProject &&
                          selectedVer.filePath === entryFilePath &&
                          !selectedMeta?.isRemovedFromLive && (
                            <span className="rounded-[4px] border border-black/[0.08] bg-[#f4f3ef] px-1.5 py-px text-[10px] font-medium text-[#57554e]">
                              入口页
                            </span>
                          )}
                        {selectedKind === 'prototype' && selectedMeta?.isRemovedFromLive && (
                          <span className="rounded-[4px] bg-amber-50 px-1.5 py-px text-[10px] font-medium text-amber-800">
                            已从画布移除
                          </span>
                        )}
                        <span
                          className="font-mono text-[10.5px] tabular-nums text-[#8a8880]"
                          title={formatVersionTimestamp(selectedVer.createdAt, locale).exact}
                        >
                          {formatVersionTimestamp(selectedVer.createdAt, locale).relative}
                        </span>
                        {selectedVer.createdByName && (() => {
                          const selectedAuthorDisplay = formatCollaboratorDisplayName(
                            selectedVer.createdByName,
                            locale
                          );
                          return (
                            <span
                              data-selected-version-author={selectedVer.createdByName}
                              data-i18n-raw="true"
                              className="inline-flex items-center gap-1 rounded-[4px] border border-black/[0.08] bg-[#faf9f6] px-1.5 py-px text-[10.5px] text-[#3a3935]"
                              title={
                                selectedVer.createdByRole
                                  ? isEn
                                    ? `Author: ${selectedAuthorDisplay} (${getWorkspaceRoleLabel(selectedVer.createdByRole, undefined, locale)})`
                                    : `创建者：${selectedAuthorDisplay}（${getWorkspaceRoleLabel(selectedVer.createdByRole)}）`
                                  : isEn
                                    ? `Author: ${selectedAuthorDisplay}`
                                    : `创建者：${selectedAuthorDisplay}`
                              }
                            >
                              <User className="h-2.5 w-2.5 shrink-0 text-[#8a8880]" />
                              <span className="max-w-[110px] truncate">
                                <RawText>{selectedAuthorDisplay}</RawText>
                              </span>
                              {currentUserId && selectedVer.createdByUserId === currentUserId && (
                                <span className="text-[9.5px] text-[#8a8880]">{tx('(我)', '(Me)')}</span>
                              )}
                            </span>
                          );
                        })()}
                        {selectedVer.note && (
                          <span
                            className="max-w-[220px] truncate text-[#57554e]"
                            data-i18n-raw="true"
                            title={selectedVer.note}
                          >
                            · <RawText>{selectedVer.note}</RawText>
                          </span>
                        )}
                        {selectedConciseDelta && (
                          <span
                            data-version-concise-delta="true"
                            className="truncate text-[#57554e]"
                            title={selectedConciseDelta}
                          >
                            · <RawText>{selectedConciseDelta}</RawText>
                          </span>
                        )}
                        {(selectedPredecessor || !selectedMeta?.matchesLive) && (
                          <button
                            type="button"
                            data-quick-compare-toggle="true"
                            onClick={() => {
                              const isComparingPred =
                                isVisualCompareMode &&
                                selectedPredecessor &&
                                effectiveCompareLeftId === selectedPredecessor.id &&
                                effectiveCompareRightId === selectedVer.id;
                              if (isComparingPred || (isVisualCompareMode && !selectedPredecessor)) {
                                setViewMode('preview');
                              } else {
                                enterVisualCompareMode({
                                  forcePairWithPredecessor: Boolean(selectedPredecessor),
                                });
                              }
                            }}
                            className={`inline-flex shrink-0 items-center gap-1 rounded-[5px] border px-1.5 py-px text-[10.5px] font-medium transition ${
                              isVisualCompareMode &&
                              (!selectedPredecessor ||
                                (effectiveCompareLeftId === selectedPredecessor.id &&
                                  effectiveCompareRightId === selectedVer.id))
                                ? 'border-[#181715]/30 bg-[#f4f3ef] text-[#181715]'
                                : 'border-black/[0.09] bg-[#faf9f6] text-[#57554e] hover:border-black/[0.25] hover:bg-white hover:text-[#181715]'
                            }`}
                            title={
                              selectedPredecessor
                                ? isEn
                                  ? `Compare previous "${localizeSystemVersionLabel(selectedPredecessor.label, locale)}" → "${localizeSystemVersionLabel(selectedVer.label, locale)}"`
                                  : `对比上一版「${selectedPredecessor.label}」→「${selectedVer.label}」`
                                : tx('开启对比差异视图', 'Open diff view')
                            }
                          >
                            <ArrowLeftRight className="h-2.5 w-2.5" />
                            <span>{selectedPredecessor ? '对比上一版' : '对比差异'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Right Action Cluster: Milestone + `⋯` More Menu + Single Unambiguous Primary CTA */}
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {onUpdateVersion && (
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateVersion(selectedVer.id, { pinned: !selectedVer.pinned })
                          }
                          className={`inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-[6px] border px-2 text-[11.5px] transition ${
                            selectedVer.pinned
                              ? 'border-[#b84a27]/40 bg-[#b84a27]/10 font-medium text-[#b84a27]'
                              : 'border-black/[0.1] bg-white text-[#57554e] hover:border-black/[0.25] hover:text-[#181715]'
                          }`}
                          title={selectedVer.pinned ? '已标记为里程碑（点击取消）' : '标记为重要里程碑'}
                          aria-label={selectedVer.pinned ? '取消里程碑' : '标记为里程碑'}
                        >
                          <Bookmark
                            className={`h-3 w-3 ${selectedVer.pinned ? 'fill-current' : ''}`}
                          />
                          <span className="hidden sm:inline">里程碑</span>
                        </button>
                      )}

                      {onDeleteVersion && confirmDeleteId === selectedVer.id && (() => {
                        const isOtherAuthor = Boolean(
                          selectedVer.createdByName &&
                            currentUserId &&
                            selectedVer.createdByUserId &&
                            selectedVer.createdByUserId !== currentUserId
                        );
                        const otherAuthorDisplay = selectedVer.createdByName
                          ? formatCollaboratorDisplayName(selectedVer.createdByName, locale)
                          : '';
                        const confirmPrompt =
                          selectedVer.pinned && isOtherAuthor
                            ? isEn
                              ? `Delete ${otherAuthorDisplay}'s milestone?`
                              : `删除 ${otherAuthorDisplay} 的里程碑？`
                            : selectedVer.pinned
                              ? tx('删除此里程碑？', 'Delete milestone?')
                              : isOtherAuthor
                                ? isEn
                                  ? `Delete ${otherAuthorDisplay}'s snapshot?`
                                  : `删除 ${otherAuthorDisplay} 的快照？`
                                : tx('确认删除？', 'Delete snapshot?');
                        return (
                          <div className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-red-200 bg-red-50 px-2 text-[11px]">
                            <span
                              className="max-w-[160px] truncate text-red-800"
                              data-i18n-raw="true"
                              title={confirmPrompt}
                            >
                              <RawText>{confirmPrompt}</RawText>
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                const survivingGroup = selectedGroupSiblings.filter(
                                  (s) => s.id !== selectedVer.id
                                );
                                const groupSiblingTarget =
                                  survivingGroup.length > 0
                                    ? survivingGroup.find(
                                        (s) => s.filePath === activeScreenFilePath
                                      ) ||
                                      (entryFilePath
                                        ? survivingGroup.find((s) => s.filePath === entryFilePath)
                                        : undefined) ||
                                      survivingGroup[0]
                                    : null;
                                const visIdx = visibleVersionList.findIndex(
                                  (v) => v.id === selectedVer.id
                                );
                                const neighbor =
                                  groupSiblingTarget ||
                                  (visIdx >= 0 && visibleVersionList[visIdx + 1]) ||
                                  (visIdx > 0 && visibleVersionList[visIdx - 1]) ||
                                  selectedPredecessor ||
                                  null;
                                preferredPostDeleteIdRef.current = neighbor ? neighbor.id : null;
                                if (compareRightId === selectedVer.id) {
                                  setCompareRightId(LIVE_TARGET_ID);
                                }
                                onDeleteVersion(selectedVer.id);
                              }}
                              className="rounded bg-red-600 px-1.5 py-0.5 font-medium text-white hover:bg-red-700"
                            >
                              删除
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded px-1 py-0.5 text-[#68665f] hover:bg-black/[0.06]"
                            >
                              取消
                            </button>
                          </div>
                        );
                      })()}

                      {/* Low-frequency actions (`重命名`, `派生新方案`, `删除`) tucked into `⋯` More Menu (Editor+ only!) */}
                      {canWriteProject && (
                        <div ref={moreMenuWrapRef} className="relative">
                          <button
                            type="button"
                            data-version-more-trigger="true"
                            aria-label="更多快照操作"
                            aria-expanded={moreMenuOpen}
                            onClick={() => {
                              setMoreMenuOpen((v) => !v);
                              setEnvPopoverOpen(false);
                              setCreateOpen(false);
                              setForkOpen(false);
                            }}
                            className={`inline-flex h-7 w-7 items-center justify-center rounded-[6px] border transition ${
                              moreMenuOpen
                                ? 'border-black/[0.28] bg-[#f4f3ef] text-[#181715]'
                                : 'border-black/[0.1] bg-white text-[#57554e] hover:border-black/[0.25] hover:text-[#181715]'
                            }`}
                            title="更多操作（重命名、派生新方案、删除）"
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" />
                          </button>

                          {moreMenuOpen && (
                            <div
                              ref={moreMenuPanelRef}
                              role="menu"
                              data-version-more-menu="true"
                              className="thin-scroll absolute top-full right-0 z-40 mt-1 min-w-44 w-max whitespace-nowrap overflow-y-auto rounded-[9px] border border-black/[0.12] bg-white p-1 text-[11.5px] shadow-[0_12px_32px_rgba(24,23,21,0.16)]"
                            >
                              {onUpdateVersion && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setMoreMenuOpen(false);
                                    setLabelDraft(selectedVer.label);
                                    setBranchDraft(selectedVer.branchName);
                                    setNoteDraft(selectedVer.note || '');
                                    setEditingLabel(true);
                                  }}
                                  className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-left text-[#3a3935] transition hover:bg-[#f4f3ef] hover:text-[#181715]"
                                >
                                  <Pencil className="h-3 w-3 shrink-0 text-[#68665f]" />
                                  <span>重命名与备注</span>
                                </button>
                              )}
                              <button
                                type="button"
                                role="menuitem"
                                disabled={Boolean(selectedVer.contentOmitted)}
                                onClick={openForkPopover}
                                className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-left text-[#3a3935] transition hover:bg-[#f4f3ef] hover:text-[#181715] disabled:cursor-not-allowed disabled:opacity-45"
                                title={
                                  selectedVer.contentOmitted
                                    ? '正在载入历史版本内容，请稍候'
                                    : '基于此快照派生一套平行设计方案'
                                }
                              >
                                <GitFork className="h-3 w-3 shrink-0 text-[#68665f]" />
                                <span>派生新方案</span>
                              </button>
                              {onDeleteVersion && (
                                <>
                                  <div className="my-1 h-px bg-black/[0.06]" />
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setMoreMenuOpen(false);
                                      setConfirmDeleteId(selectedVer.id);
                                    }}
                                    className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-left text-red-700 transition hover:bg-red-50"
                                  >
                                    <Trash2 className="h-3 w-3 shrink-0" />
                                    <span>删除此快照</span>
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Unambiguous 3-State Primary CTA Button */}
                      {canWriteProject && (() => {
                        const artifactKey = getArtifactVersionKey(selectedVer.kind, selectedVer.filePath);
                        const headId =
                          activeVersionByKey?.[artifactKey] ||
                          resolveParentVersionId(
                            { versions, activeVersionByKey },
                            selectedVer.kind,
                            selectedVer.filePath
                          );
                        const headVer = headId ? versions.find((v) => v.id === headId) : undefined;
                        const onDifferentHeadBranch = Boolean(
                          headVer &&
                            headVer.id !== selectedVer.id &&
                            headVer.branchName !== selectedVer.branchName &&
                            (isCustomVersionBranch(headVer.branchName) ||
                              isCustomVersionBranch(selectedVer.branchName))
                        );
                        const stageAndFileMatch =
                          selectedKind === 'sketch'
                            ? activeStage === 'sketch'
                            : activeStage === 'prototype' && activeScreenFilePath === selectedVer.filePath;
                        const matchesLiveNoBranchSwitch =
                          Boolean(selectedMeta?.matchesLive) && !onDifferentHeadBranch;
                        const alreadyActiveCanvas = matchesLiveNoBranchSwitch && stageAndFileMatch;
                        const matchesLiveOnOtherStageOrScreen =
                          matchesLiveNoBranchSwitch && !stageAndFileMatch;
                        const isContentOmitted = Boolean(selectedVer.contentOmitted);

                        // 1. Already viewing this exact live canvas -> muted/disabled `当前正在使用`
                        if (alreadyActiveCanvas) {
                          return (
                            <button
                              type="button"
                              disabled
                              data-primary-cta-state="active-live"
                              className="inline-flex h-7 cursor-default items-center gap-1.5 whitespace-nowrap rounded-[6px] border border-black/[0.08] bg-[#f4f3ef] px-2.5 text-[11.5px] font-medium text-[#8a8880]"
                              title="当前画布正在使用此版本"
                            >
                              <Check className="h-3 w-3 text-[#15803d]" />
                              <span>当前正在使用</span>
                            </button>
                          );
                        }

                        // 2. Content already matches live state for that page/sketch, workspace is on another page/stage -> `在画布中查看`
                        if (matchesLiveOnOtherStageOrScreen) {
                          return (
                            <button
                              type="button"
                              data-primary-cta-state="focus-live"
                              onClick={() => {
                                if (selectedKind === 'sketch') {
                                  onFocusLiveArtifact?.({ stage: 'sketch' });
                                } else {
                                  onFocusLiveArtifact?.({
                                    stage: 'prototype',
                                    filePath: selectedVer.filePath,
                                  });
                                }
                                onClose();
                              }}
                              className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-[6px] border border-black/[0.16] bg-white px-2.5 text-[11.5px] font-medium text-[#181715] transition hover:border-black/[0.32] hover:bg-[#faf9f6]"
                              title="该版本已与画布最新状态一致，点击直接切至对应页面查看（不产生冗余恢复写入）"
                            >
                              <ArrowUpRight className="h-3.5 w-3.5" />
                              <span>在画布中查看</span>
                            </button>
                          );
                        }

                        // 3. Content differs / restores deleted page / switches branch -> solid primary button
                        return (
                          <button
                            type="button"
                            data-primary-cta-state="restore"
                            disabled={agentBusy || actionBusy || isContentOmitted}
                            onClick={() => runGuardedWrite(() => onRestore(selectedVer))}
                            title={
                              isContentOmitted
                                ? '正在载入历史版本内容，请稍候'
                                : agentBusy
                                  ? '生成任务进行中，请等待完成或先停止'
                                  : selectedKind === 'prototype' && selectedMeta?.isRemovedFromLive
                                    ? '将已移除的页面重新找回至画布（恢复前保留其余页面不动）'
                                    : onDifferentHeadBranch
                                      ? isEn
                                        ? `Switch active canvas baseline to "${getBranchDisplayLabel(selectedVer.branchName, locale)}"`
                                        : `将当前画布基线切换至方案「${getBranchDisplayLabel(selectedVer.branchName)}」`
                                      : '恢复前会自动备份当前画布到版本树，可随时回溯'
                            }
                            className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-[6px] bg-[#181715] px-3 text-[11.5px] font-medium text-white transition hover:bg-[#2e2c29] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>
                              {isContentOmitted
                                ? '载入内容中...'
                                : selectedMeta?.matchesLive && onDifferentHeadBranch
                                  ? '切至此方案'
                                  : selectedKind === 'prototype' && selectedMeta?.isRemovedFromLive
                                    ? '找回此页面'
                                    : '恢复到此版本'}
                            </span>
                          </button>
                        );
                      })()}
                    </div>
                  </div>

                  {/* Compact Multi-Page Group Tabs (tucked cleanly into Layer 1 without verbose duplicate banners) */}
                  {selectedGroupSiblings.length > 1 && (() => {
                    const allGroupLiveAndAligned =
                      activeStage === 'prototype' &&
                      selectedGroupSiblings.every((sib) => {
                        const sibMeta = graph.metaById.get(sib.id);
                        if (!sibMeta?.matchesLive) return false;
                        const sibKey = getArtifactVersionKey(sib.kind, sib.filePath);
                        const sibHeadId =
                          activeVersionByKey?.[sibKey] ||
                          resolveParentVersionId(
                            { versions, activeVersionByKey },
                            sib.kind,
                            sib.filePath
                          );
                        const sibHeadVer = sibHeadId
                          ? versions.find((x) => x.id === sibHeadId)
                          : undefined;
                        return !(
                          sibHeadVer &&
                          sibHeadVer.id !== sib.id &&
                          sibHeadVer.branchName !== sib.branchName &&
                          (isCustomVersionBranch(sibHeadVer.branchName) ||
                            isCustomVersionBranch(sib.branchName))
                        );
                      });
                    const groupHasOmitted = selectedGroupSiblings.some((s) => s.contentOmitted);

                    return (
                      <div
                        data-version-group-bar="true"
                        className="mt-2 flex items-center justify-between gap-2 border-t border-black/[0.05] pt-1.5 text-[11px]"
                      >
                        <div className="no-scrollbar -my-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1 py-1 scroll-px-1">
                          <span className="inline-flex shrink-0 items-center gap-1 pr-1 text-[10.5px] text-[#8a8880]">
                            <Layers className="h-3 w-3 shrink-0" />
                            <span>同组页面</span>
                          </span>
                          {selectedGroupSiblings.map((sib) => {
                            const sibActive = sib.id === selectedVer.id;
                            const sibMeta = graph.metaById.get(sib.id);
                            return (
                              <button
                                key={sib.id}
                                type="button"
                                onClick={() => {
                                  ensureVersionVisibleInFilters(sib);
                                  selectVersionSmart(sib);
                                }}
                                data-i18n-raw="true"
                                title={`${formatScreenCompact(sib.filePath)}${sibMeta?.isRemovedFromLive ? (isEn ? ' (Removed from canvas)' : '（画布已移除）') : ''}`}
                                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border px-2 py-0.5 text-[10.5px] transition ${
                                  sibActive
                                    ? 'border-[#181715] bg-[#181715] font-medium text-white'
                                    : 'border-black/[0.09] bg-[#faf9f6] text-[#3a3935] hover:border-black/[0.24] hover:bg-white hover:text-[#181715]'
                                }`}
                              >
                                <span className="max-w-[130px] truncate">
                                  <RawText>{getScreenDisplayTitle(sib.filePath)}</RawText>
                                </span>
                                {sibMeta?.isRemovedFromLive && (
                                  <span
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                      sibActive ? 'bg-amber-300' : 'bg-amber-500'
                                    }`}
                                    aria-hidden="true"
                                  />
                                )}
                              </button>
                            );
                          })}
                        </div>

                        {onRestoreGroup && !allGroupLiveAndAligned && (
                          <button
                            type="button"
                            disabled={agentBusy || actionBusy || groupHasOmitted}
                            onClick={() =>
                              runGuardedWrite(() =>
                                onRestoreGroup(selectedGroupSiblings, {
                                  preferredFilePath: selectedVer.filePath,
                                  groupLabel: selectedVer.groupLabel,
                                })
                              )
                            }
                            title={
                              groupHasOmitted
                                ? '正在载入历史版本内容，请稍候'
                                : agentBusy
                                  ? '生成任务进行中，请等待完成或先停止'
                                  : `一键恢复本组全部 ${selectedGroupSiblings.length} 个页面（恢复前自动备份未归档改动）`
                            }
                            className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border border-black/[0.14] bg-white px-2 text-[10.5px] font-medium text-[#181715] transition hover:border-black/[0.3] hover:bg-[#faf9f6] disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            <RotateCcw className="h-2.5 w-2.5" />
                            <span>
                              {groupHasOmitted
                                ? '载入中...'
                                : `恢复整组 (${selectedGroupSiblings.length} 页)`}
                            </span>
                          </button>
                        )}
                      </div>
                    );
                  })()}

                  {/* Fork New Scheme Popover */}
                  {forkOpen && (
                    <form
                      ref={forkPopoverRef}
                      onSubmit={handleConfirmFork}
                      className="thin-scroll absolute top-full right-2 z-40 mt-1.5 w-[328px] max-w-[calc(100vw-32px)] overflow-y-auto rounded-[10px] border border-black/[0.14] bg-white p-3.5 text-[12px] shadow-[0_16px_42px_rgba(24,23,21,0.18)] sm:right-4"
                    >
                      <div className="flex items-center justify-between border-b border-black/[0.06] pb-2">
                        <span className="font-medium text-[#181715]">从此快照派生新方案</span>
                        <button
                          type="button"
                          onClick={() => setForkOpen(false)}
                          className="rounded p-0.5 text-[#8a8880] hover:bg-black/[0.05]"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="mt-2.5 space-y-2.5">
                        <label className="block">
                          <span className="text-[11px] text-[#68665f]">新方案名称</span>
                          <input
                            autoFocus
                            value={forkBranchDraft}
                            onChange={(e) => setForkBranchDraft(e.target.value)}
                            placeholder="例如：深色方案 / 精简版布局"
                            className="mt-1 w-full rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3] focus:bg-white"
                          />
                        </label>
                        <label className="block">
                          <span className="text-[11px] text-[#68665f]">起始快照标题</span>
                          <input
                            value={forkLabelDraft}
                            onChange={(e) => setForkLabelDraft(e.target.value)}
                            className="mt-1 w-full rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[12px] outline-none focus:border-black/[0.3] focus:bg-white"
                          />
                        </label>
                        <div className="flex items-center gap-1.5 text-[11.5px] text-[#3a3935]">
                          <label className="inline-flex cursor-pointer items-center gap-2">
                            <input
                              type="checkbox"
                              disabled={agentBusy}
                              checked={forkSwitchCanvas && !agentBusy}
                              onChange={(e) => setForkSwitchCanvas(e.target.checked)}
                              className="accent-[#181715]"
                            />
                            <span>创建后切至画布编辑</span>
                          </label>
                          <InfoTip
                            size="xs"
                            label="方案切换说明"
                            content="切换前会自动将当前画布备份到版本树，可随时恢复。"
                          />
                        </div>
                      </div>
                      <div className="mt-3 flex justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setForkOpen(false)}
                          className="rounded-[6px] px-2.5 py-1 text-[11.5px] text-[#68665f] hover:bg-black/[0.04]"
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          className="rounded-[6px] bg-[#181715] px-3 py-1 text-[11.5px] font-medium text-white hover:bg-[#2e2c29]"
                        >
                          派生新方案
                        </button>
                      </div>
                    </form>
                  )}
                </div>

                {/* ============================================================
                    LAYER 2: LIGHTWEIGHT INSPECTION BAR (MODE TABS + `⚙ 预览环境` POPOVER)
                   ============================================================ */}
                <div
                  data-version-compare-toolbar="true"
                  className="relative flex min-h-[38px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-black/[0.07] bg-[#faf9f6] px-3.5 py-1 text-[11px]"
                >
                  {/* Left: Primary 4-Mode Switcher (`预览 | 对比差异 | 变更摘要 | 源码`) + Contextual Compare Sub-Controls */}
                  <div className="flex flex-wrap items-center gap-2">
                    <div
                      role="tablist"
                      aria-label="版本检视模式"
                      className="inline-flex h-7 items-center gap-0.5 rounded-[7px] bg-[#ebe9e3] p-[2px]"
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewMode === 'preview'}
                        onClick={() => setViewMode('preview')}
                        className={`inline-flex h-full items-center gap-1 whitespace-nowrap rounded-[5px] px-2.5 text-[11px] transition ${
                          viewMode === 'preview'
                            ? 'bg-white font-medium text-[#181715] shadow-xs'
                            : 'text-[#68665f] hover:text-[#181715]'
                        }`}
                      >
                        <Eye className="h-3 w-3" />
                        <span>预览</span>
                      </button>

                      <button
                        type="button"
                        role="tab"
                        aria-selected={isVisualCompareMode}
                        onClick={() => {
                          if (!isVisualCompareMode) {
                            enterVisualCompareMode();
                          }
                        }}
                        className={`inline-flex h-full items-center gap-1 whitespace-nowrap rounded-[5px] px-2.5 text-[11px] transition ${
                          isVisualCompareMode
                            ? 'bg-white font-medium text-[#181715] shadow-xs'
                            : 'text-[#68665f] hover:text-[#181715]'
                        }`}
                      >
                        <Columns2 className="h-3 w-3" />
                        <span>对比差异</span>
                      </button>

                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewMode === 'summary'}
                        onClick={() => setViewMode('summary')}
                        className={`inline-flex h-full items-center gap-1 whitespace-nowrap rounded-[5px] px-2.5 text-[11px] transition ${
                          viewMode === 'summary'
                            ? 'bg-white font-medium text-[#181715] shadow-xs'
                            : 'text-[#68665f] hover:text-[#181715]'
                        }`}
                      >
                        <FileText className="h-3 w-3" />
                        <span>变更摘要</span>
                      </button>

                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewMode === 'code'}
                        onClick={() => setViewMode('code')}
                        className={`inline-flex h-full items-center gap-1 whitespace-nowrap rounded-[5px] px-2.5 text-[11px] transition ${
                          viewMode === 'code'
                            ? 'bg-white font-medium text-[#181715] shadow-xs'
                            : 'text-[#68665f] hover:text-[#181715]'
                        }`}
                      >
                        <Code2 className="h-3 w-3" />
                        <span>{selectedKind === 'sketch' ? '清单' : '源码'}</span>
                      </button>
                    </div>

                    {/* Sub-controls shown cleanly ONLY when in visual compare mode */}
                    {isVisualCompareMode && (
                      <>
                        <span
                          className="hidden h-3.5 w-px bg-black/[0.1] sm:inline-block"
                          aria-hidden="true"
                        />
                        <div
                          data-compare-submode-group="true"
                          className="inline-flex h-7 items-center gap-0.5 rounded-[6px] border border-black/[0.09] bg-white p-[2px]"
                        >
                          {selectedKind === 'sketch' && (
                            <button
                              type="button"
                              onClick={() => {
                                lastSketchCompareModeRef.current = 'overlay';
                                setViewMode('overlay');
                              }}
                              className={`inline-flex h-full items-center gap-1 whitespace-nowrap rounded-[3px] px-2 text-[10.5px] transition ${
                                viewMode === 'overlay'
                                  ? 'bg-[#181715] font-medium text-white'
                                  : 'text-[#68665f] hover:text-[#181715]'
                              }`}
                            >
                              <Layers className="h-3 w-3" />
                              <span>叠影</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              if (selectedKind === 'sketch') {
                                lastSketchCompareModeRef.current = 'split';
                              } else {
                                lastProtoCompareModeRef.current = 'split';
                              }
                              setViewMode('split');
                            }}
                            className={`inline-flex h-full items-center gap-1 whitespace-nowrap rounded-[3px] px-2 text-[10.5px] transition ${
                              viewMode === 'split'
                                ? 'bg-[#181715] font-medium text-white'
                                : 'text-[#68665f] hover:text-[#181715]'
                            }`}
                          >
                            <Columns2 className="h-3 w-3" />
                            <span>并排</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (selectedKind === 'sketch') {
                                lastSketchCompareModeRef.current = 'slider';
                              } else {
                                lastProtoCompareModeRef.current = 'slider';
                              }
                              setViewMode('slider');
                            }}
                            className={`inline-flex h-full items-center gap-1 whitespace-nowrap rounded-[3px] px-2 text-[10.5px] transition ${
                              viewMode === 'slider'
                                ? 'bg-[#181715] font-medium text-white'
                                : 'text-[#68665f] hover:text-[#181715]'
                            }`}
                          >
                            <SlidersHorizontal className="h-3 w-3" />
                            <span>滑块</span>
                          </button>
                        </div>

                        {selectedKind === 'prototype' && viewMode === 'split' && (
                          <button
                            type="button"
                            onClick={() => setSyncScroll((v) => !v)}
                            title="滚动一侧时自动同步另一侧滚动位置"
                            className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border px-2 text-[10.5px] transition ${
                              syncScroll
                                ? 'border-[#181715]/25 bg-white font-medium text-[#181715]'
                                : 'border-black/[0.08] bg-transparent text-[#8a8880] hover:text-[#181715]'
                            }`}
                          >
                            <Link2 className="h-3 w-3" />
                            <span>同步滚动</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>

                  {/* Right: Compact A/B selectors ONLY for non-visual views (`summary`/`code`), OR `⚙ 预览环境` Popover */}
                  <div className="flex shrink-0 items-center gap-1.5">
                    {(viewMode === 'summary' || viewMode === 'code') && (
                      <div className="flex flex-wrap items-center gap-1">
                        <div
                          className="flex h-7 max-w-[164px] items-center gap-1 overflow-hidden rounded-[6px] border border-black/[0.09] bg-white px-2"
                          data-i18n-raw="true"
                          title={isEn ? `Base A: ${leftSide.label}` : `基准 A：${leftSide.label}`}
                        >
                          <span className="h-2 w-2 shrink-0 rounded-full bg-[#b84a27]" />
                          <span className="shrink-0 font-mono text-[10px] font-semibold text-[#b84a27]">
                            A
                          </span>
                          <StudioSelect
                            size="bare"
                            wrapperClassName="min-w-0 flex-1"
                            aria-label="选择基准版本 A"
                            value={effectiveCompareLeftId || selectedVer.id}
                            onChange={(e) => setCompareLeftId(e.target.value)}
                            className="bg-transparent text-[11px] text-[#181715]"
                          >
                            {compareSideOptions.map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                <RawText>{opt.label}</RawText>
                              </option>
                            ))}
                          </StudioSelect>
                        </div>

                        <button
                          type="button"
                          onClick={handleSwapCompareSides}
                          className="grid h-7 w-7 shrink-0 place-items-center rounded-[6px] border border-black/[0.09] bg-white text-[#68665f] transition hover:border-black/[0.25] hover:text-[#181715]"
                          title="互换基准 A 与对比 B"
                          aria-label="互换基准 A 与对比 B"
                        >
                          <ArrowLeftRight className="h-3 w-3" />
                        </button>

                        <div
                          className="flex h-7 max-w-[164px] items-center gap-1 overflow-hidden rounded-[6px] border border-black/[0.09] bg-white px-2"
                          data-i18n-raw="true"
                          title={isEn ? `Compare B: ${rightSide.label}` : `对比 B：${rightSide.label}`}
                        >
                          <span className="h-2 w-2 shrink-0 rounded-full bg-[#15803d]" />
                          <span className="shrink-0 font-mono text-[10px] font-semibold text-[#15803d]">
                            B
                          </span>
                          <StudioSelect
                            size="bare"
                            wrapperClassName="min-w-0 flex-1"
                            aria-label="选择对比版本 B"
                            value={effectiveCompareRightId}
                            onChange={(e) => setCompareRightId(e.target.value)}
                            className="bg-transparent text-[11px] text-[#181715]"
                          >
                            {compareSideOptions.map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                <RawText>{opt.label}</RawText>
                              </option>
                            ))}
                          </StudioSelect>
                        </div>
                      </div>
                    )}

                    {/* Consolidated `⚙ 预览环境` Popover (Viewport + 4-State Simulator + Theme Polarity) */}
                    {isProtoVisualInspection && (
                      <div ref={envPopoverWrapRef} className="relative">
                        <button
                          type="button"
                          data-version-env-trigger="true"
                          data-env-nondefault={isEnvNonDefault ? 'true' : undefined}
                          aria-expanded={envPopoverOpen}
                          aria-label="预览环境设置"
                          onClick={() => {
                            setEnvPopoverOpen((v) => !v);
                            setMoreMenuOpen(false);
                          }}
                          className={`inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-[6px] border px-2.5 text-[11px] transition ${
                            envPopoverOpen || isEnvNonDefault
                              ? 'border-[#181715]/25 bg-white font-medium text-[#181715] shadow-xs'
                              : 'border-black/[0.09] bg-white text-[#57554e] hover:border-black/[0.24] hover:text-[#181715]'
                          }`}
                        >
                          <Settings2 className="h-3 w-3 shrink-0 text-[#68665f]" />
                          <span>
                            预览环境
                            {envSummaryChips.length > 0 ? ` · ${envSummaryChips.join(' / ')}` : ''}
                          </span>
                          {isEnvNonDefault && (
                            <span
                              className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#b84a27]"
                              aria-hidden="true"
                            />
                          )}
                        </button>

                        {envPopoverOpen && (
                          <div
                            ref={envPopoverPanelRef}
                            data-version-preview-controls="true"
                            className="thin-scroll absolute top-full right-0 z-40 mt-1.5 w-[288px] max-w-[calc(100vw-32px)] overflow-y-auto rounded-[10px] border border-black/[0.14] bg-white p-3 text-[11.5px] shadow-[0_16px_42px_rgba(24,23,21,0.18)]"
                          >
                            <div className="flex items-center justify-between border-b border-black/[0.06] pb-2">
                              <span className="font-medium text-[#181715]">预览环境设置</span>
                              {isEnvNonDefault && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setViewport('desktop');
                                    setPreviewViewState('populated');
                                    setPreviewThemePolarity(defaultThemePolarity);
                                  }}
                                  className="text-[10.5px] font-medium text-[#b84a27] hover:underline"
                                >
                                  恢复默认
                                </button>
                              )}
                            </div>

                            <div className="mt-2.5 space-y-3">
                              {/* 1. Viewport Preset */}
                              <div>
                                <div className="mb-1 text-[10.5px] text-[#8a8880]">视口尺寸</div>
                                <div className="grid grid-cols-3 gap-0.5 rounded-[6px] bg-[#f4f3ef] p-[2px]">
                                  {(
                                    [
                                      { id: 'desktop', label: '桌面', icon: Monitor, title: '桌面视图 (1280px)' },
                                      { id: 'tablet', label: '平板', icon: Tablet, title: '平板视图 (768px)' },
                                      { id: 'mobile', label: '手机', icon: Smartphone, title: '手机视图 (390px)' },
                                    ] as const
                                  ).map((vp) => {
                                    const Icon = vp.icon;
                                    const active = viewport === vp.id;
                                    return (
                                      <button
                                        key={vp.id}
                                        type="button"
                                        onClick={() => setViewport(vp.id)}
                                        title={vp.title}
                                        className={`inline-flex items-center justify-center gap-1 rounded-[4px] py-1 text-[11px] transition ${
                                          active
                                            ? 'bg-white font-medium text-[#181715] shadow-xs'
                                            : 'text-[#68665f] hover:text-[#181715]'
                                        }`}
                                      >
                                        <Icon className="h-3 w-3" />
                                        <span>{vp.label}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>

                              {/* 2. 4-State Simulator */}
                              <div>
                                <div className="mb-1 flex items-center justify-between text-[10.5px] text-[#8a8880]">
                                  <span>视图态模拟</span>
                                  {previewViewState !== 'populated' && (
                                    <span className="text-[10px] text-[#57554e]">
                                      {viewMode === 'preview'
                                        ? envInspectedStates?.nativeStates[previewViewState]
                                          ? '原生业务态'
                                          : '系统兜底预览'
                                        : envBeforeStates?.nativeStates[previewViewState] &&
                                            envAfterStates?.nativeStates[previewViewState]
                                          ? '双侧原生'
                                          : envBeforeStates?.nativeStates[previewViewState] ||
                                              envAfterStates?.nativeStates[previewViewState]
                                            ? '单侧原生'
                                            : '系统兜底预览'}
                                    </span>
                                  )}
                                </div>
                                <div className="grid grid-cols-4 gap-0.5 rounded-[6px] bg-[#f4f3ef] p-[2px]">
                                  {PREVIEW_STATE_OPTIONS.map((st) => {
                                    const active = previewViewState === st.id;
                                    const hasNative =
                                      st.id === 'populated'
                                        ? true
                                        : viewMode === 'preview'
                                          ? Boolean(envInspectedStates?.nativeStates[st.id])
                                          : Boolean(
                                              envBeforeStates?.nativeStates[st.id] ||
                                                envAfterStates?.nativeStates[st.id]
                                            );
                                    return (
                                      <button
                                        key={st.id}
                                        type="button"
                                        aria-pressed={active}
                                        onClick={() => setPreviewViewState(st.id)}
                                        className={`inline-flex items-center justify-center gap-1 rounded-[4px] py-1 text-[11px] transition ${
                                          active
                                            ? 'bg-white font-medium text-[#181715] shadow-xs'
                                            : 'text-[#68665f] hover:text-[#181715]'
                                        }`}
                                      >
                                        <span>{st.label}</span>
                                        {st.id !== 'populated' && hasNative && (
                                          <span
                                            className="h-1.5 w-1.5 rounded-full bg-[#15803d]"
                                            aria-hidden="true"
                                          />
                                        )}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>

                              {/* 3. Theme Polarity */}
                              <div>
                                <div className="mb-1 text-[10.5px] text-[#8a8880]">
                                  主题明暗（规范默认：{resolvedThemeInfo.dsIsNativeDark ? '深色' : '浅色'}）
                                </div>
                                <div className="grid grid-cols-3 gap-0.5 rounded-[6px] bg-[#f4f3ef] p-[2px]">
                                  {PREVIEW_THEME_OPTIONS.map((opt) => {
                                    const active = previewThemePolarity === opt.id;
                                    return (
                                      <button
                                        key={opt.id}
                                        type="button"
                                        aria-pressed={active}
                                        onClick={() => setPreviewThemePolarity(opt.id)}
                                        title={opt.title}
                                        className={`inline-flex items-center justify-center gap-1 rounded-[4px] py-1 text-[11px] transition ${
                                          active
                                            ? 'bg-white font-medium text-[#181715] shadow-xs'
                                            : 'text-[#68665f] hover:text-[#181715]'
                                        }`}
                                      >
                                        {opt.id === 'light' && <Sun className="h-3 w-3" />}
                                        {opt.id === 'dark' && <Moon className="h-3 w-3" />}
                                        <span>{opt.label}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* ============================================================
                    MAIN VISUAL PREVIEW & COMPARISON STAGE
                   ============================================================ */}
                <div className="relative min-h-0 flex-1 overflow-hidden">
                  {previewNavNotice && (
                    <div
                      role="status"
                      className="pointer-events-none absolute right-3 bottom-3 z-30 rounded-[7px] border border-black/[0.12] bg-[#181715]/90 px-2.5 py-1.5 text-[11px] text-white shadow-sm"
                    >
                      <RawText>{t(previewNavNotice)}</RawText>
                    </div>
                  )}
                  {(viewMode === 'preview'
                    ? Boolean(selectedVer.contentOmitted)
                    : Boolean(
                        selectedVer.contentOmitted ||
                          leftSide.contentOmitted ||
                          rightSide.contentOmitted
                      )) ? (
                    <div className="flex h-full w-full items-center justify-center bg-[#f8f7f4] px-6 text-center text-[12px] text-[#68665f]">
                      正在从服务端载入该历史快照的完整内容，请稍候...
                    </div>
                  ) : (
                    <VersionVisualStage
                      kind={selectedKind}
                      viewMode={viewMode}
                      viewport={viewport}
                      syncScroll={syncScroll}
                      beforeLabel={leftSide.label}
                      beforeMeta={leftSide.meta}
                      beforeContent={leftSide.content}
                      beforeFilePath={leftSide.filePath}
                      beforeResourceLock={leftSide.resourceLock}
                      beforeMissingNotice={leftSide.missingNotice}
                      afterLabel={rightSide.label}
                      afterMeta={rightSide.meta}
                      afterContent={rightSide.content}
                      afterFilePath={rightSide.filePath}
                      afterResourceLock={rightSide.resourceLock}
                      afterMissingNotice={rightSide.missingNotice}
                      inspectedContent={selectedVer.content}
                      inspectedLabel={localizeSystemVersionLabel(selectedVer.label, locale)}
                      inspectedFilePath={selectedVer.filePath}
                      inspectedResourceLock={selectedVer.resourceLock}
                      inspectedQuery={
                        previewNavParams?.filePath === selectedVer.filePath
                          ? previewNavParams.query
                          : undefined
                      }
                      inspectedHash={
                        previewNavParams?.filePath === selectedVer.filePath
                          ? previewNavParams.hash
                          : undefined
                      }
                      tokensCss={tokensCss}
                      tokensPending={tokensPending}
                      tweaks={tweaks}
                      previewViewState={previewViewState}
                      onPreviewViewStateChange={setPreviewViewState}
                      previewThemePolarity={previewThemePolarity}
                      onPreviewThemePolarityChange={setPreviewThemePolarity}
                      onPreviewNavigateTarget={handlePreviewNavigateTarget}
                      onPreviewHistoryNavigate={handlePreviewHistoryNavigate}
                      previewSessionKey={previewSessionCounterRef.current}
                      hideInlineEnvBar
                      compareOptions={compareSideOptions}
                      beforeSelectedId={effectiveCompareLeftId || selectedVer.id}
                      afterSelectedId={effectiveCompareRightId}
                      onSelectBeforeId={setCompareLeftId}
                      onSelectAfterId={setCompareRightId}
                      onSwapSides={handleSwapCompareSides}
                      onRequestViewMode={setViewMode}
                      allowExternalAssets={allowExternalAssets}
                    />
                  )}
                </div>
              </>
            )}
          </main>
        </div>
      </div>
    </div>
  );
};
