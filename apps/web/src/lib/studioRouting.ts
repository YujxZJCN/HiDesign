import {
  normalizePrototypeViewState,
  normalizeScreenFilePath,
  PROJECT_LIFECYCLE_STATUSES,
  type ProjectLifecycleStatus,
  type ProjectSortOrder,
  type PrototypeViewState,
  type StageMode,
} from '@hidesign/shared';
import type { DesignSystemModalTab } from '../components/od/DesignSystemModals';
import type {
  DesignSystemPolarityFilter,
  DesignSystemSourceFilter,
} from './designSystemDisplay';

export type HomeSection = 'home' | 'projects' | 'design-systems' | 'trash';

export type HomeLibraryModalId =
  | 'create-ds'
  | 'extract-url'
  | 'import-ds'
  | 'subscriptions'
  | 'brand-assets';

export type ProjectWorkspaceViewMode = 'preview' | 'code' | 'flow' | 'deck';
export type ProjectWorkspaceMetaFile = 'DESIGN.md' | 'tokens.css' | 'sketch.json';
export type ProjectWorkspacePanelId = 'versions' | 'critique' | 'tweaks' | 'share';
export type PrototypeDeviceViewport = 'desktop' | 'tablet' | 'mobile';

export type RawSearchParamsInput =
  | Record<string, string | string[] | undefined>
  | URLSearchParams
  | string
  | null
  | undefined;

export interface HomeRouteQuery {
  section?: HomeSection;
  q?: string;
  sort?: ProjectSortOrder;
  status?: ProjectLifecycleStatus;
  folder?: string;
  tag?: string;
  category?: string;
  polarity?: DesignSystemPolarityFilter;
  source?: DesignSystemSourceFilter;
  ds?: string;
  tab?: DesignSystemModalTab;
  modal?: HomeLibraryModalId;
}

export interface EntryHomeUrlFilterSnapshot {
  statusFilter: 'all' | ProjectLifecycleStatus;
  folderFilter: string;
  tagFilter: string;
  dsSearch: string;
  dsCategory: string;
  dsPolarityFilter: DesignSystemPolarityFilter;
  dsSourceFilter: DesignSystemSourceFilter;
}

export interface HomeUrlSyncState {
  projectSearch?: string;
  projectSort?: ProjectSortOrder;
  filters?: Partial<EntryHomeUrlFilterSnapshot>;
  ds?: string | null;
  tab?: DesignSystemModalTab | null;
  modal?: HomeLibraryModalId | null;
}

export interface ProjectRouteQuery {
  stage?: StageMode;
  screen?: string;
  state?: PrototypeViewState;
  viewport?: PrototypeDeviceViewport;
  view?: ProjectWorkspaceViewMode;
  split?: boolean;
  file?: ProjectWorkspaceMetaFile;
  files?: boolean;
  panel?: ProjectWorkspacePanelId;
  pane?: 'chat' | 'canvas';
  ds?: string;
  tab?: DesignSystemModalTab;
}

export interface ProjectRightWorkspaceUrlSnapshot {
  viewport: PrototypeDeviceViewport;
  defaultViewport: PrototypeDeviceViewport;
  showTweaks: boolean;
  showFiles: boolean;
  inspectMetaFile: ProjectWorkspaceMetaFile | null;
  showCode: boolean;
  codeSplitMode: boolean;
  flowCanvasMode: boolean;
  deckMode: boolean;
}

export interface ProjectUrlSyncState {
  stage?: StageMode;
  includeStage?: boolean;
  screen?: string;
  includeScreen?: boolean;
  entryScreen?: string;
  viewState?: PrototypeViewState;
  workspace?: Partial<ProjectRightWorkspaceUrlSnapshot>;
  panel?: ProjectWorkspacePanelId | null;
  mobilePane?: 'chat' | 'canvas';
  isMobileViewport?: boolean;
  ds?: string | null;
  tab?: DesignSystemModalTab | null;
}

export type ParsedStudioLocation =
  | {
      view: 'project';
      projectId: string;
      projectQuery: ProjectRouteQuery;
    }
  | {
      view: 'home';
      homeSection: HomeSection;
      homeQuery: HomeRouteQuery;
      isLegacyQuerySection: boolean;
    };

export const HOME_SECTION_PATHS: Record<HomeSection, string> = {
  home: '/',
  projects: '/projects',
  'design-systems': '/design-systems',
  trash: '/trash',
};

const VALID_HOME_SECTIONS = new Set<HomeSection>([
  'home',
  'projects',
  'design-systems',
  'trash',
]);

const VALID_PROJECT_SORTS = new Set<ProjectSortOrder>([
  'updated-desc',
  'updated-asc',
  'name-asc',
]);

const VALID_LIFECYCLE_STATUSES = new Set<ProjectLifecycleStatus>(PROJECT_LIFECYCLE_STATUSES);

const VALID_DS_POLARITIES = new Set<DesignSystemPolarityFilter>([
  'all',
  'light',
  'warm',
  'dark',
]);

const VALID_DS_SOURCES = new Set<DesignSystemSourceFilter>([
  'all',
  'builtin',
  'custom',
  'url-extract',
  'import',
  'subscription',
]);

const VALID_DS_TABS = new Set<DesignSystemModalTab>([
  'specimen',
  'edit',
  'design-md',
  'tokens',
]);

const VALID_HOME_MODALS = new Set<HomeLibraryModalId>([
  'create-ds',
  'extract-url',
  'import-ds',
  'subscriptions',
  'brand-assets',
]);

const VALID_STAGES = new Set<StageMode>(['idea', 'sketch', 'prototype']);

const VALID_VIEWPORTS = new Set<PrototypeDeviceViewport>(['desktop', 'tablet', 'mobile']);

const VALID_WORKSPACE_VIEWS = new Set<ProjectWorkspaceViewMode>([
  'preview',
  'code',
  'flow',
  'deck',
]);

const VALID_META_FILES = new Set<ProjectWorkspaceMetaFile>([
  'DESIGN.md',
  'tokens.css',
  'sketch.json',
]);

const VALID_WORKSPACE_PANELS = new Set<ProjectWorkspacePanelId>([
  'versions',
  'critique',
  'tweaks',
  'share',
]);

export function safeDecodeUriSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizeHomeSection(raw: unknown): HomeSection | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (VALID_HOME_SECTIONS.has(trimmed as HomeSection)) {
    return trimmed as HomeSection;
  }
  return null;
}

export function getHomeSectionPath(section: HomeSection): string {
  return HOME_SECTION_PATHS[section] || '/';
}

export function normalizePrototypeDeviceViewport(
  raw: unknown
): PrototypeDeviceViewport | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return VALID_VIEWPORTS.has(trimmed as PrototypeDeviceViewport)
    ? (trimmed as PrototypeDeviceViewport)
    : null;
}

export function normalizeDesignSystemModalTab(
  raw: unknown
): DesignSystemModalTab | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return VALID_DS_TABS.has(trimmed as DesignSystemModalTab)
    ? (trimmed as DesignSystemModalTab)
    : null;
}

function toUrlSearchParams(input: RawSearchParamsInput): URLSearchParams {
  if (!input) return new URLSearchParams();
  if (input instanceof URLSearchParams) return input;
  if (typeof input === 'string') {
    return new URLSearchParams(input.startsWith('?') ? input.slice(1) : input);
  }
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') {
      sp.set(key, value);
    } else if (Array.isArray(value) && typeof value[0] === 'string') {
      sp.set(key, value[0]);
    }
  }
  return sp;
}

function cleanParamString(raw: string | null, maxLen = 200): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

export function parseHomeRouteQuery(input: RawSearchParamsInput): HomeRouteQuery {
  const sp = toUrlSearchParams(input);
  const out: HomeRouteQuery = {};

  const sec = normalizeHomeSection(sp.get('section'));
  if (sec) out.section = sec;

  const q = cleanParamString(sp.get('q'), 160);
  if (q) out.q = q;

  const rawSort = sp.get('sort')?.trim() as ProjectSortOrder | undefined;
  if (rawSort && VALID_PROJECT_SORTS.has(rawSort)) {
    out.sort = rawSort;
  }

  const rawStatus = sp.get('status')?.trim().toLowerCase() as ProjectLifecycleStatus | undefined;
  if (rawStatus && VALID_LIFECYCLE_STATUSES.has(rawStatus)) {
    out.status = rawStatus;
  }

  const folder = cleanParamString(sp.get('folder'), 120);
  if (folder && folder !== 'all') {
    out.folder = folder;
  }

  const tag = cleanParamString(sp.get('tag'), 120);
  if (tag && tag !== 'all') {
    out.tag = tag;
  }

  const category = cleanParamString(sp.get('category'), 80);
  if (category && category !== 'all') {
    out.category = category;
  }

  const rawPolarity = sp.get('polarity')?.trim().toLowerCase() as
    | DesignSystemPolarityFilter
    | undefined;
  if (rawPolarity && rawPolarity !== 'all' && VALID_DS_POLARITIES.has(rawPolarity)) {
    out.polarity = rawPolarity;
  }

  const rawSource = sp.get('source')?.trim().toLowerCase() as
    | DesignSystemSourceFilter
    | undefined;
  if (rawSource && rawSource !== 'all' && VALID_DS_SOURCES.has(rawSource)) {
    out.source = rawSource;
  }

  const ds = cleanParamString(sp.get('ds'), 120);
  if (ds) {
    out.ds = ds;
    const tab = normalizeDesignSystemModalTab(sp.get('tab'));
    if (tab) out.tab = tab;
  }

  const rawModal = sp.get('modal')?.trim().toLowerCase() as HomeLibraryModalId | undefined;
  if (rawModal && VALID_HOME_MODALS.has(rawModal)) {
    out.modal = rawModal;
  }

  return out;
}

export function parseProjectRouteQuery(input: RawSearchParamsInput): ProjectRouteQuery {
  const sp = toUrlSearchParams(input);
  const out: ProjectRouteQuery = {};

  const rawStage = sp.get('stage')?.trim().toLowerCase() as StageMode | undefined;
  if (rawStage && VALID_STAGES.has(rawStage)) {
    out.stage = rawStage;
  }

  const rawScreen = cleanParamString(sp.get('screen'), 160);
  if (rawScreen) {
    out.screen = normalizeScreenFilePath(rawScreen) || rawScreen;
  }

  const rawState = sp.get('state')?.trim().toLowerCase();
  if (rawState) {
    const normalizedState = normalizePrototypeViewState(rawState);
    if (
      rawState === 'populated' ||
      rawState === 'empty' ||
      rawState === 'loading' ||
      rawState === 'error'
    ) {
      out.state = normalizedState;
    }
  }

  const vp = normalizePrototypeDeviceViewport(sp.get('viewport'));
  if (vp) {
    out.viewport = vp;
  }

  const rawView = sp.get('view')?.trim().toLowerCase() as ProjectWorkspaceViewMode | undefined;
  if (rawView && VALID_WORKSPACE_VIEWS.has(rawView)) {
    out.view = rawView;
  }

  const rawSplit = sp.get('split')?.trim().toLowerCase();
  if (rawSplit === '0' || rawSplit === 'false') {
    out.split = false;
  } else if (rawSplit === '1' || rawSplit === 'true') {
    out.split = true;
  }

  const rawMetaFile = sp.get('file')?.trim() as ProjectWorkspaceMetaFile | undefined;
  if (rawMetaFile && VALID_META_FILES.has(rawMetaFile)) {
    out.file = rawMetaFile;
  }

  const rawFiles = sp.get('files')?.trim().toLowerCase();
  if (rawFiles === '1' || rawFiles === 'true') {
    out.files = true;
  }

  const rawPanel = sp.get('panel')?.trim().toLowerCase() as ProjectWorkspacePanelId | undefined;
  if (rawPanel && VALID_WORKSPACE_PANELS.has(rawPanel)) {
    out.panel = rawPanel;
  }

  const rawPane = sp.get('pane')?.trim().toLowerCase();
  if (rawPane === 'chat' || rawPane === 'canvas') {
    out.pane = rawPane;
  }

  const ds = cleanParamString(sp.get('ds'), 120);
  if (ds) {
    out.ds = ds;
    const tab = normalizeDesignSystemModalTab(sp.get('tab'));
    if (tab) out.tab = tab;
  }

  return out;
}

export function parseStudioLocation(pathname: string, search = ''): ParsedStudioLocation {
  const cleanPath = (pathname || '/').replace(/\/+$/, '') || '/';
  const projectMatch = cleanPath.match(/^\/p\/([^/]+)$/);
  if (projectMatch?.[1]) {
    return {
      view: 'project',
      projectId: safeDecodeUriSegment(projectMatch[1]),
      projectQuery: parseProjectRouteQuery(search),
    };
  }

  const homeQuery = parseHomeRouteQuery(search);
  if (cleanPath === '/design-systems') {
    return {
      view: 'home',
      homeSection: 'design-systems',
      homeQuery,
      isLegacyQuerySection: false,
    };
  }
  if (cleanPath === '/projects') {
    return {
      view: 'home',
      homeSection: 'projects',
      homeQuery,
      isLegacyQuerySection: false,
    };
  }
  if (cleanPath === '/trash') {
    return {
      view: 'home',
      homeSection: 'trash',
      homeQuery,
      isLegacyQuerySection: false,
    };
  }

  const legacySec = homeQuery.section;
  return {
    view: 'home',
    homeSection: legacySec || 'home',
    homeQuery,
    isLegacyQuerySection: Boolean(legacySec),
  };
}

export function buildHomeSectionUrl(
  section: HomeSection,
  state?: HomeUrlSyncState
): string {
  const basePath = getHomeSectionPath(section);
  if (!state) return basePath;
  const sp = new URLSearchParams();

  if (section === 'home') {
    if (state.projectSort && state.projectSort !== 'updated-desc') {
      sp.set('sort', state.projectSort);
    }
  } else if (section === 'projects') {
    const q = (state.projectSearch || '').trim();
    if (q) sp.set('q', q);
    if (state.projectSort && state.projectSort !== 'updated-desc') {
      sp.set('sort', state.projectSort);
    }
    const st = state.filters?.statusFilter;
    if (st && st !== 'all') sp.set('status', st);
    const folder = state.filters?.folderFilter;
    if (folder && folder !== 'all') sp.set('folder', folder);
    const tag = state.filters?.tagFilter;
    if (tag && tag !== 'all') sp.set('tag', tag);
  } else if (section === 'design-systems') {
    const q = (state.filters?.dsSearch || '').trim();
    if (q) sp.set('q', q);
    const cat = state.filters?.dsCategory;
    if (cat && cat !== 'all') sp.set('category', cat);
    const pol = state.filters?.dsPolarityFilter;
    if (pol && pol !== 'all') sp.set('polarity', pol);
    const src = state.filters?.dsSourceFilter;
    if (src && src !== 'all') sp.set('source', src);
  }

  if (state.ds) {
    sp.set('ds', state.ds);
    if (state.tab && state.tab !== 'specimen') {
      sp.set('tab', state.tab);
    }
  } else if (state.modal) {
    sp.set('modal', state.modal);
  }

  const qs = sp.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

export function buildProjectWorkspaceUrl(
  projectId: string,
  state?: ProjectUrlSyncState
): string {
  const basePath = `/p/${encodeURIComponent(projectId)}`;
  if (!state) return basePath;
  const sp = new URLSearchParams();
  const stage = state.stage || 'idea';

  if (state.includeStage && state.stage) {
    sp.set('stage', state.stage);
  }

  if (
    state.includeScreen &&
    state.screen &&
    (stage === 'prototype' || state.screen !== (state.entryScreen || 'index.html'))
  ) {
    sp.set('screen', state.screen);
  }

  if (state.viewState && state.viewState !== 'populated') {
    sp.set('state', state.viewState);
  }

  const ws = state.workspace;
  if (stage === 'prototype' && ws) {
    if (ws.viewport && ws.defaultViewport && ws.viewport !== ws.defaultViewport) {
      sp.set('viewport', ws.viewport);
    }
    if (ws.showCode) {
      sp.set('view', 'code');
      if (ws.codeSplitMode === false) {
        sp.set('split', '0');
      }
    } else if (ws.flowCanvasMode) {
      sp.set('view', 'flow');
    } else if (ws.deckMode) {
      sp.set('view', 'deck');
    }
    if (ws.inspectMetaFile) {
      sp.set('file', ws.inspectMetaFile);
    }
    if (ws.showFiles) {
      sp.set('files', '1');
    }
  }

  const effectivePanel =
    state.panel || (stage === 'prototype' && ws?.showTweaks ? 'tweaks' : null);
  if (effectivePanel) {
    sp.set('panel', effectivePanel);
  }

  if (state.isMobileViewport && state.mobilePane === 'chat') {
    sp.set('pane', 'chat');
  }

  if (state.ds) {
    sp.set('ds', state.ds);
    if (state.tab && state.tab !== 'specimen') {
      sp.set('tab', state.tab);
    }
  }

  const qs = sp.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}
