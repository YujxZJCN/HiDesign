import type { WorkspacePermission } from './permissions';
import type { StageSyncSource, StageSyncState } from './stageWorkflow';
import type { CommentMentionRecord } from './collabCrdt';
import type { DesignSystemSourceMeta } from './designSystemTaxonomy';
import type { UiLocale } from './i18nRuntime';
import type {
  DesignSystemLinkedResources,
  ResourceLicenseType,
  WorkspaceBrandKitRecord,
  WorkspaceResourceHistoryEntry,
  WorkspaceResourceKind,
  WorkspaceResourceMeta,
  WorkspaceResourceRecord,
} from './resourceLibrary';
import type {
  SketchArrowhead,
  SketchFillStyle,
  SketchFontFamilyPreset,
  SketchStrokeStyle,
  SketchTextAlign,
  SketchVerticalAlign,
  WireframeDeviceTarget,
  WireframeLayoutConfig,
} from './wireframeConfig';

export type StageMode = 'idea' | 'sketch' | 'prototype';

/** Project lifecycle governance status for PM & Workspace workflows. */
export type ProjectLifecycleStatus = 'draft' | 'in_review' | 'approved' | 'archived';

export const PROJECT_LIFECYCLE_STATUSES: readonly ProjectLifecycleStatus[] = [
  'draft',
  'in_review',
  'approved',
  'archived',
];

/** Default soft-delete retention window (30 days) before automatic physical purge. */
export const TRASH_RETENTION_DAYS = 30;
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** Orthogonal transient view lifecycle state for Stage 3 prototype preview (never mutates persisted tweaks). */
export type PrototypeViewState = 'populated' | 'empty' | 'loading' | 'error';

/** Independent theme polarity control: follows Design System by default, or forces light/dark preview. */
export type ThemePolarity = 'auto' | 'light' | 'dark';

/** Legacy alias retained for callers importing PrototypeStateMode. */
export type PrototypeStateMode = PrototypeViewState;

/** Explicit Stage 3 prototype file architecture strategy (linked with Stage 2 wireframe layout). */
export type PrototypeArchitecture = 'auto' | 'single-spa' | 'multi-page';

export interface PrototypeConfig {
  architecture: PrototypeArchitecture;
  entryFilePath?: string;
  /** Explicit project-level opt-in allowing external HTTPS images, scripts, styles, fonts, and fetch inside the prototype sandbox CSP */
  allowExternalAssets?: boolean;
}

export interface PrototypePreviewContext {
  stateMode?: PrototypeViewState;
  themePolarity?: ThemePolarity;
  viewport?: 'desktop' | 'tablet' | 'mobile';
}

export type CloudAiProviderId = 'openrouter' | 'anthropic' | 'google' | 'openai' | 'deepseek';
export type LocalCliProviderId = 'local-codex' | 'local-claude';
export type AiProviderId = CloudAiProviderId | LocalCliProviderId;

export const LOCAL_CLI_DEFAULT_MODEL = 'default';

export const CLOUD_AI_PROVIDERS: readonly CloudAiProviderId[] = [
  'openrouter',
  'anthropic',
  'google',
  'openai',
  'deepseek',
];

export function isCloudAiProvider(provider?: string | null): provider is CloudAiProviderId {
  return (
    provider === 'openrouter' ||
    provider === 'anthropic' ||
    provider === 'google' ||
    provider === 'openai' ||
    provider === 'deepseek'
  );
}

export function isLocalCliProvider(provider?: string | null): provider is LocalCliProviderId {
  return provider === 'local-codex' || provider === 'local-claude';
}

export function isAiProviderId(provider?: string | null): provider is AiProviderId {
  return isCloudAiProvider(provider) || isLocalCliProvider(provider);
}

export function getAiProviderLabel(provider: AiProviderId, locale: UiLocale = 'zh'): string {
  switch (provider) {
    case 'local-codex':
      return locale === 'en' ? 'Local Codex CLI' : '本地 Codex CLI';
    case 'local-claude':
      return locale === 'en' ? 'Local Claude Code' : '本地 Claude Code';
    case 'openrouter':
      return 'OpenRouter';
    case 'anthropic':
      return 'Anthropic';
    case 'google':
      return 'Google AI Studio';
    case 'openai':
      return 'OpenAI';
    case 'deepseek':
      return 'DeepSeek';
  }
}

export function getAiProviderShortTag(provider: AiProviderId, locale: UiLocale = 'zh'): string {
  switch (provider) {
    case 'local-codex':
      return locale === 'en' ? 'Codex Local' : 'Codex 本地';
    case 'local-claude':
      return locale === 'en' ? 'Claude Local' : 'Claude 本地';
    default:
      return provider;
  }
}

export function formatModelDisplayLabel(
  provider: AiProviderId,
  model?: string | null,
  locale: UiLocale = 'zh'
): string {
  const trimmed = (model || '').trim();
  if (isLocalCliProvider(provider)) {
    if (!trimmed || trimmed.toLowerCase() === LOCAL_CLI_DEFAULT_MODEL) {
      return getAiProviderShortTag(provider, locale);
    }
    return trimmed.split('/').pop() || trimmed;
  }
  return trimmed.split('/').pop() || trimmed || provider;
}

export function formatProviderBadgeLabel(
  provider: AiProviderId,
  locale: UiLocale = 'zh'
): string {
  switch (provider) {
    case 'local-codex':
      return locale === 'en' ? 'Codex Local' : 'Codex 本地';
    case 'local-claude':
      return locale === 'en' ? 'Claude Local' : 'Claude 本地';
    case 'openrouter':
      return 'OpenRouter';
    case 'anthropic':
      return 'Anthropic';
    case 'google':
      return 'Google';
    case 'openai':
      return 'OpenAI';
    case 'deepseek':
      return 'DeepSeek';
  }
}

export interface SavedModelIdentityLike {
  id: string;
  provider: AiProviderId;
  model: string;
  baseUrl?: string;
}

function isDefaultLocalCliModel(m: Pick<SavedModelIdentityLike, 'provider' | 'model'>): boolean {
  const trimmed = (m.model || '').trim().toLowerCase();
  return isLocalCliProvider(m.provider) && (!trimmed || trimmed === LOCAL_CLI_DEFAULT_MODEL);
}

export function formatSavedModelGatewaySuffix(
  m: SavedModelIdentityLike,
  list: ReadonlyArray<Pick<SavedModelIdentityLike, 'id' | 'provider' | 'model'>>,
  locale: UiLocale = 'zh'
): string {
  if (isLocalCliProvider(m.provider)) return '';
  const trimmed = (m.model || '').trim();
  const hasCollision = list.some(
    (other) =>
      other.id !== m.id && other.provider === m.provider && (other.model || '').trim() === trimmed
  );
  if (!hasCollision) return '';
  if (m.baseUrl) {
    try {
      return ` (${new URL(m.baseUrl).host})`;
    } catch {
      return ` (${m.baseUrl})`;
    }
  }
  return locale === 'en' ? ' (Official)' : ' (官方直连)';
}

export function formatSavedModelOptionLabel(
  m: SavedModelIdentityLike,
  list: ReadonlyArray<Pick<SavedModelIdentityLike, 'id' | 'provider' | 'model'>>,
  locale: UiLocale = 'zh'
): string {
  const modelLabel = isDefaultLocalCliModel(m)
    ? locale === 'en'
      ? 'CLI Default'
      : 'CLI 默认'
    : formatModelDisplayLabel(m.provider, m.model, locale);
  const gatewaySuffix = formatSavedModelGatewaySuffix(m, list, locale);
  const providerLabel = formatProviderBadgeLabel(m.provider, locale);
  return `${modelLabel}${gatewaySuffix} · ${providerLabel}`;
}

export function formatSavedModelSummaryLabel(
  m: SavedModelIdentityLike,
  list: ReadonlyArray<Pick<SavedModelIdentityLike, 'id' | 'provider' | 'model'>>,
  locale: UiLocale = 'zh'
): string {
  const modelLabel = isDefaultLocalCliModel(m)
    ? locale === 'en'
      ? 'CLI Default'
      : 'CLI 默认'
    : formatModelDisplayLabel(m.provider, m.model, locale);
  const gatewaySuffix = formatSavedModelGatewaySuffix(m, list, locale);
  const hasCrossProviderSameModel = list.some(
    (other) =>
      other.id !== m.id &&
      other.provider !== m.provider &&
      ((isDefaultLocalCliModel(m) && isDefaultLocalCliModel(other)) ||
        (other.model || '').trim() === (m.model || '').trim())
  );
  if (hasCrossProviderSameModel) {
    return `${modelLabel}${gatewaySuffix} · ${formatProviderBadgeLabel(m.provider, locale)}`;
  }
  return `${modelLabel}${gatewaySuffix}`;
}

export function formatActiveModelTriggerLabel(
  m: SavedModelIdentityLike,
  list: ReadonlyArray<Pick<SavedModelIdentityLike, 'id' | 'provider' | 'model'>>,
  locale: UiLocale = 'zh'
): string {
  if (isDefaultLocalCliModel(m)) {
    return getAiProviderShortTag(m.provider, locale);
  }
  const baseLabel = `${formatModelDisplayLabel(m.provider, m.model, locale)}${formatSavedModelGatewaySuffix(m, list, locale)}`;
  const trimmed = (m.model || '').trim();
  const hasCrossProviderSameModel = list.some(
    (other) =>
      other.id !== m.id &&
      other.provider !== m.provider &&
      !isDefaultLocalCliModel(other) &&
      (other.model || '').trim() === trimmed
  );
  if (hasCrossProviderSameModel) {
    return `${baseLabel} · ${formatProviderBadgeLabel(m.provider, locale)}`;
  }
  return baseLabel;
}

export function formatModelRoutingTooltipSummary(
  activeModel: SavedModelIdentityLike,
  list: ReadonlyArray<SavedModelIdentityLike>,
  routing?: {
    fastModelId?: string | null;
    flagshipModelId?: string | null;
  },
  locale: UiLocale = 'zh'
): string {
  const base = formatSavedModelOptionLabel(activeModel, list, locale);
  if (!routing) return base;
  const fastProfile = routing.fastModelId
    ? list.find((m) => m.id === routing.fastModelId)
    : undefined;
  const flagshipProfile = routing.flagshipModelId
    ? list.find((m) => m.id === routing.flagshipModelId)
    : undefined;
  const parts: string[] = [];
  if (fastProfile && fastProfile.id !== activeModel.id) {
    const label = formatActiveModelTriggerLabel(fastProfile, list, locale);
    parts.push(locale === 'en' ? `Q&A: ${label}` : `问答：${label}`);
  }
  if (flagshipProfile && flagshipProfile.id !== activeModel.id) {
    const label = formatActiveModelTriggerLabel(flagshipProfile, list, locale);
    parts.push(locale === 'en' ? `Build: ${label}` : `生成：${label}`);
  }
  if (parts.length === 0) return base;
  return locale === 'en'
    ? `${base} (${parts.join('; ')})`
    : `${base}（${parts.join('；')}）`;
}

export interface LocalCliRuntimeStatus {
  provider: LocalCliProviderId;
  label: string;
  binary: string;
  enabled: boolean;
  installed: boolean;
  authenticated: boolean;
  binaryPath?: string;
  version?: string;
  authDetail?: string;
  defaultModel?: string;
  suggestedModels?: string[];
  loginHint: string;
  reason?: string;
}

export interface LocalRuntimesResponse {
  enabled: boolean;
  disabledReason?: string;
  runtimes: LocalCliRuntimeStatus[];
  checkedAt: string;
}

export interface ByokProviderConfig {
  provider: AiProviderId;
  model: string;
  apiKey: string;
  baseUrl?: string;
  /** Optional explicit/probed multimodal capability override: true=vision, false=text-only, undefined=auto */
  visionSupported?: boolean;
}

export interface TensionCard {
  id: string;
  title: string;
  tagline: string;
  persona: string;
  differentiator: string;
  accentHint: string;
  recommendedDesignSystem: string;
}

export interface GenUIDecisionOption {
  id: string;
  label: string;
  description?: string;
  tag?: string;
}

export interface GenUIDecisionSurface {
  id: string;
  stage?: StageMode;
  kind: 'choice' | 'multi-choice' | 'confirmation';
  title: string;
  description?: string;
  options: GenUIDecisionOption[];
  defaultSelected?: string[];
  resolvedValue?: string[];
}

export interface DesignTweaks {
  /** Only overrides the active Design System when explicitly customized by the user */
  accentColor?: string;
  radiusPx?: number;
  densityScale: number;
  fontMood: 'design-system' | 'sans' | 'editorial' | 'mono' | 'rounded' | 'artistic';
  /** Optional custom font family selected from the Workspace Resource Library for headings/display */
  customFontDisplay?: string;
  /** Optional canonical `res://font/...` URI for `customFontDisplay` */
  customFontDisplayUri?: string;
  /** Optional custom font family selected from the Workspace Resource Library for body copy */
  customFontBody?: string;
  /** Optional canonical `res://font/...` URI for `customFontBody` */
  customFontBodyUri?: string;
  /** Legacy dark mode flag retained for backward compatibility with persisted projects */
  darkMode: boolean;
  /** Orthogonal theme polarity: 'auto' (follow Design System), 'light', or 'dark' */
  themePolarity?: ThemePolarity;
}

export interface ScreenSpec {
  id: string;
  code: string;
  title: string;
  route: string;
  filePath: string;
  purpose: string;
}

export interface ProductGraph {
  brief: string;
  activeTensionId: string;
  tensionCards: TensionCard[];
  genuiSurfaces: GenUIDecisionSurface[];
  designSystemSlug: string;
  /** True when the user or Agent explicitly chose/locked a design system (false/omitted for default placeholder 'claude') */
  designSystemLocked?: boolean;
  /** Optional mounted Brand Kit ID / slug from the Workspace Resource Library */
  brandKitId?: string;
  /** Optional supplemental single-resource `res://...` bindings mounted onto this project */
  boundResourceUris?: string[];
  wireframeTemplateSlug: string;
  /** Orthogonal Sketch device (auto | desktop | mobile) & screen layout (auto | single | multi-flow) */
  wireframeConfig?: WireframeLayoutConfig;
  prototypeTemplateSlug: string;
  /** Explicit Stage 3 prototype architecture & entry screen config */
  prototypeConfig?: PrototypeConfig;
  tweaks: DesignTweaks;
  screens: ScreenSpec[];
}

export interface VersionActorInfo {
  userId?: string;
  userName: string;
  role?: WorkspaceRole;
  isWorkspaceOwner?: boolean;
}

export interface ArtifactVersionRecord {
  id: string;
  projectId: string;
  parentVersionId: string | null;
  branchName: string;
  stage: StageMode;
  kind: 'excalidraw_scene' | 'prototype_html';
  filePath: string;
  label: string;
  content: string;
  createdAt: string;
  /** Optional authenticated user ID when created or triggered by a logged-in workspace member */
  createdByUserId?: string;
  /** Optional display name of the member who created or triggered this snapshot */
  createdByName?: string;
  /** Optional workspace role of the creator at snapshot creation time */
  createdByRole?: WorkspaceRole;
  /** Optional user-starred milestone flag */
  pinned?: boolean;
  /** Optional user note / milestone annotation */
  note?: string;
  /** Optional batch/group ID linking coordinated multi-page snapshots captured or generated together */
  groupId?: string;
  /** Optional human label for a coordinated multi-page snapshot group */
  groupLabel?: string;
  /** Lightweight `res://... -> sha256` lock preserving exact historical asset versions for this snapshot */
  resourceLock?: Record<string, string>;
  /** Wire-only hint set by `?lite=1` / SSR bootstrap when bulky historical `content` was stripped for lazy hydration */
  contentOmitted?: boolean;
  /** Wire-only original byte length when `contentOmitted` is true */
  contentBytes?: number;
}

export interface ProjectCommentRecord {
  id: string;
  projectId: string;
  filePath: string;
  author: string;
  /** Optional authenticated user ID when posted by a logged-in workspace member */
  authorUserId?: string;
  role: string;
  elementId: string;
  elementLabel: string;
  selector?: string;
  htmlHint?: string;
  /** Normalized 0..100 coordinates over the prototype canvas as fallback when DOM anchor is unavailable */
  xPct?: number;
  yPct?: number;
  /** Last known DOM bounding rect inside iframe viewport (px) for anchor.ts recovery */
  anchorRect?: { x: number; y: number; width: number; height: number };
  anchoredVersion?: number;
  body: string;
  /** Resolved workspace members mentioned via `@member` in this comment */
  mentions?: CommentMentionRecord[];
  /** Visibility scope: internal team comments default to 'internal'; external guest review comments are 'public' */
  visibility?: 'internal' | 'public';
  status: 'open' | 'resolved_by_agent';
  createdAt: string;
}

export interface CritiqueItemRecord {
  id: string;
  stage: StageMode;
  /** Optional target HTML screen filePath (e.g. 'detail.html') for multi-screen prototype reviews */
  filePath?: string;
  /** Optional stage-specific target identifier (e.g. Stage 1 feature/section ID or Stage 2 frame/element ID) */
  targetRef?: string;
  personaName: string;
  personaRole: string;
  severity: 'insight' | 'warning' | 'opportunity';
  title: string;
  comment: string;
  fixPrompt: string;
  resolved: boolean;
}

export interface ReferenceImageAttachment {
  id: string;
  name: string;
  dataUrl: string;
  size?: number;
}

export interface ContextChipRef {
  id: string;
  kind: 'file' | 'design-system' | 'sketch' | 'resource' | 'brand-kit';
  label: string;
  value: string;
  /** Optional resource category tag when `kind === 'resource'` */
  resourceKind?: string;
}

export interface AgentToolStepRecord {
  id: string;
  name: string;
  label: string;
  status: 'running' | 'done' | 'error';
  detail?: string;
  durationMs?: number;
}

export interface StageActionProposal {
  id: string;
  targetStage: StageMode;
  actionKind: 'advance' | 'sync' | 'edit';
  buttonLabel: string;
  reason: string;
  followUpPrompt: string;
  displayPrompt?: string;
  syncSource?: StageSyncSource;
  executed?: boolean;
}

export interface ChatTurnRecord {
  id: string;
  role: 'user' | 'assistant';
  stage: StageMode;
  agentBadge?: string;
  content: string;
  /** Concise human-friendly display label for button-triggered system prompts */
  displayContent?: string;
  thinking?: string;
  toolSteps?: AgentToolStepRecord[];
  actionsTaken?: string[];
  stageProposal?: StageActionProposal;
  attachments?: { name: string; dataUrl?: string }[];
  contextRefs?: ContextChipRef[];
  quotedContext?: string;
  modelUsed?: string;
  /** Present when an Agent/LLM turn fails or no API key is configured */
  error?: string;
  errorCode?: 'MODEL_NOT_CONFIGURED' | 'MODEL_ERROR';
  retryPrompt?: string;
  retrySyncSource?: StageSyncSource;
  retryDisplayContent?: string;
  createdAt: string;
}

export interface ProjectRecord {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  activeStage: StageMode;
  productGraph: ProductGraph;
  sketchSceneJson: string;
  activeScreenFilePath: string;
  files: Record<string, string>;
  /** Total prototype screen count preserved when non-cover screens are omitted in list summaries */
  screenCount?: number;
  /** Total chat message count preserved when messages are omitted in list summaries */
  messageCount?: number;
  /** True when the project has semantic sketch elements even if sketchSceneJson is omitted in list summaries */
  hasSketchSummary?: boolean;
  /** Semantic sketch element count preserved when sketchSceneJson is omitted in list summaries */
  sketchElementCountSummary?: number;
  /** Total snapshot version count preserved when versions are omitted in list summaries */
  versionCountSummary?: number;
  /** Open unresolved critique count preserved when critiques are omitted in list summaries */
  openCritiqueCountSummary?: number;
  /** True when loaded via lightweight `ProjectListSummary` (`?summary=1`) prior to full hydration */
  listSummaryOnly?: boolean;
  versions: ArtifactVersionRecord[];
  /** Tracks the active baseline version ID per artifact key ('sketch' or filePath e.g. 'index.html') */
  activeVersionByKey?: Record<string, string>;
  /** Active draft `res://... -> sha256` lock preventing silent layout breakage when workspace assets update */
  resourceLock?: Record<string, string>;
  comments: ProjectCommentRecord[];
  critiques: CritiqueItemRecord[];
  messages: ChatTurnRecord[];
  /** Tracks upstream/downstream sync revisions across Idea -> Sketch -> Prototype */
  stageSync?: StageSyncState;
  shareSlug: string;
  /** Explicit opt-in flag for public share links; defaults to false (private) when unset */
  shareEnabled?: boolean;
  /** Optional fine-grained public share controls (pinned version, passcode, expiry, comment permissions & comment isolation) */
  shareConfig?: PublicShareConfig;
  /** Project lifecycle governance status ('draft' | 'in_review' | 'approved' | 'archived') */
  lifecycleStatus?: ProjectLifecycleStatus;
  /** Optional workspace folder / collection name */
  folder?: string;
  /** Optional concise project tags for Home / workspace filtering */
  tags?: string[];
  /** ISO-8601 soft-delete timestamp when moved to the 30-day Trash Bin */
  deletedAt?: string | null;
  updatedAt: string;
}

/**
 * Lightweight project card summary for Home / Project List surfaces (`GET /api/projects?summary=1`),
 * omitting chat history, Base64 attachments, historical versions, comments, and non-cover files.
 */
export interface ProjectListSummary {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  activeStage: StageMode;
  activeScreenFilePath: string;
  screenCount: number;
  messageCount?: number;
  hasSketch?: boolean;
  sketchElementCount?: number;
  versionCount?: number;
  openCritiqueCount?: number;
  coverFilePath: string;
  coverHtml: string;
  sketchSceneJson: string;
  productGraph: ProductGraph;
  resourceLock?: Record<string, string>;
  stageSync?: StageSyncState;
  shareSlug: string;
  shareEnabled?: boolean;
  lifecycleStatus?: ProjectLifecycleStatus;
  folder?: string;
  tags?: string[];
  deletedAt?: string | null;
  updatedAt: string;
}

/**
 * Deduplicated metadata-only descriptor returned in `summaries` on `GET /api/projects?summary=1`
 * so `coverHtml`, `sketchSceneJson`, and `productGraph` are never serialized twice alongside `projects[]`.
 */
export type ProjectSummaryDescriptor = Omit<
  ProjectListSummary,
  'coverHtml' | 'sketchSceneJson' | 'productGraph' | 'stageSync' | 'resourceLock'
>;

/** Public share view of a project with internal workspace identifiers stripped. */
export type PublicProjectRecord = Omit<ProjectRecord, 'workspaceId'> & {
  /** Precomputed Design System post-author token override flag (stageSync itself is stripped for privacy) */
  designSystemOverride?: boolean;
};

export interface PublicShareConfig {
  /** Optional pinned historical version ID (or coordinated group snapshot) served on `/share/[slug]` */
  pinnedVersionId?: string | null;
  /** Server-only salted scrypt passcode hash protecting `/share/[slug]` (always stripped from public responses) */
  passcodeHash?: string | null;
  /** Safe client-visible indicator that a passcode is configured on `/share/[slug]` */
  hasPasscode?: boolean;
  /** Optional ISO-8601 expiration timestamp after which `/share/[slug]` returns 410 Gone */
  expiresAt?: string | null;
  /** Whether external guests can submit comments on `/share/[slug]` (defaults to true) */
  allowComments?: boolean;
  /** Whether internal workspace comments are exposed on `/share/[slug]` (defaults to false) */
  exposeInternalComments?: boolean;
}

/**
 * Consistent case-insensitive boolean environment flag parser shared across `@hidesign/db`
 * and `@hidesign/agent-core`.
 */
export function parseEnvBooleanFlag(raw: string | undefined): boolean | undefined {
  const normalized = (raw || '').trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  return undefined;
}

export type AuthMode = 'none' | 'password' | 'accounts';
export type AuthSource = 'local' | 'password' | 'session' | 'proxy';

export interface AuthCapabilities {
  mode: AuthMode;
  authRequired: boolean;
  passwordConfigured: boolean;
  allowSignup: boolean;
  inviteRequired: boolean;
  sharedWorkspace: boolean;
  proxyHeaderEnabled: boolean;
  isFirstUserBootstrap?: boolean;
  /** True in `accounts` mode when at least one active workspace invite code exists */
  workspaceInviteAvailable?: boolean;
  /** True when external SMTP or Resend email delivery is configured (otherwise local outbox fallback is used) */
  emailConfigured?: boolean;
  /** Active email transport backend */
  emailDeliveryMode?: 'smtp' | 'resend' | 'local-outbox';
}

export function getAccessPasswordFromEnv(
  env: Record<string, string | undefined> = process.env
): string {
  return (env.HIDESIGN_ACCESS_PASSWORD || '').trim();
}

/**
 * Resolves the unified HiDesign auth mode across `@hidesign/db`, `@hidesign/agent-core`, and `@hidesign/web`:
 * - Explicit `HIDESIGN_AUTH_MODE=none | password | accounts` always takes precedence (unrecognized non-empty values fail closed).
 * - Otherwise, non-empty `HIDESIGN_ACCESS_PASSWORD` activates `password` mode.
 * - Otherwise, legacy `HIDESIGN_REQUIRE_AUTH=true|1|on|yes` activates `accounts` mode.
 * - Default is `none` (zero-friction local single-user studio).
 */
export function resolveAuthMode(
  env: Record<string, string | undefined> = process.env
): AuthMode {
  const explicit = (env.HIDESIGN_AUTH_MODE || '').trim().toLowerCase();
  if (explicit === 'none' || explicit === 'password' || explicit === 'accounts') {
    return explicit;
  }
  const accessPassword = getAccessPasswordFromEnv(env);
  if (explicit) {
    // Unrecognized explicit HIDESIGN_AUTH_MODE fails closed rather than silently exposing the app
    return accessPassword ? 'password' : 'accounts';
  }
  if (accessPassword) {
    return 'password';
  }
  if (parseEnvBooleanFlag(env.HIDESIGN_REQUIRE_AUTH) === true) {
    return 'accounts';
  }
  return 'none';
}

export function isAuthRequiredFromEnv(
  env: Record<string, string | undefined> = process.env
): boolean {
  return resolveAuthMode(env) !== 'none';
}

export function isSignupAllowedFromEnv(
  env: Record<string, string | undefined> = process.env
): boolean {
  return parseEnvBooleanFlag(env.HIDESIGN_ALLOW_SIGNUP) === true;
}

export function getInviteCodeFromEnv(
  env: Record<string, string | undefined> = process.env
): string {
  return (env.HIDESIGN_INVITE_CODE || '').trim();
}

export function isSharedWorkspaceEnabledFromEnv(
  env: Record<string, string | undefined> = process.env
): boolean {
  return parseEnvBooleanFlag(env.HIDESIGN_SHARED_WORKSPACE) === true;
}

export function getTrustProxyUserHeaderFromEnv(
  env: Record<string, string | undefined> = process.env
): string {
  return (env.HIDESIGN_TRUST_PROXY_USER_HEADER || '').trim().toLowerCase();
}

export function getTrustProxyEmailHeaderFromEnv(
  env: Record<string, string | undefined> = process.env
): string {
  return (env.HIDESIGN_TRUST_PROXY_EMAIL_HEADER || '').trim().toLowerCase();
}

export function getTrustProxyNameHeaderFromEnv(
  env: Record<string, string | undefined> = process.env
): string {
  return (env.HIDESIGN_TRUST_PROXY_NAME_HEADER || '').trim().toLowerCase();
}

export function getTrustProxyAdminUsersFromEnv(
  env: Record<string, string | undefined> = process.env
): Set<string> {
  const raw = (env.HIDESIGN_TRUST_PROXY_ADMIN_USERS || '').trim();
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export interface DesignSystemCatalogItem {
  id: string;
  slug: string;
  name: string;
  category: string;
  description: string;
  swatch: {
    accent: string;
    bg: string;
    ink: string;
  };
  files: string[];
  hasComponentsHtml?: boolean;
  isCustom?: boolean;
  /** Optional concise Chinese/English style tags for multi-axis search */
  tags?: string[];
  /** Optional provenance metadata for URL-extracted, imported, subscribed, or custom specs */
  source?: DesignSystemSourceMeta;
  /** Explicit resource bindings (custom fonts, dual-polarity logo, icon packs, Brand Kit) */
  linkedResources?: DesignSystemLinkedResources;
  /** Admin/Owner official lock protecting core brand design systems from accidental edits/deletes */
  officialLocked?: boolean;
  /** Soft-deprecation flag hiding retired systems from new-project defaults without breaking old projects */
  deprecated?: boolean;
  /** Commercial license classification */
  licenseType?: ResourceLicenseType;
}

export interface TemplateCatalogItem {
  id: string;
  name: string;
  stage: 'sketch' | 'prototype';
  fileCount: number;
}

export interface SkillCatalogItem {
  id: string;
  stage: 'idea' | 'critique' | 'prototype';
  fileCount: number;
}

export interface AssetCatalog {
  extractedAt: string;
  upstream: string;
  license: string;
  designSystems: DesignSystemCatalogItem[];
  templates: TemplateCatalogItem[];
  skills: SkillCatalogItem[];
}

export interface AnnotationTargetedElement {
  id: string;
  tag: string;
  text: string;
  htmlSnippet: string;
  rect?: { x: number; y: number; width: number; height: number };
}

export interface AgentRunRequest {
  projectId: string;
  stage: StageMode;
  prompt: string;
  /** Concise human-facing summary rendered in chat bubble for button-triggered prompts */
  displayContent?: string;
  /** Present when the user explicitly triggers an upstream-to-downstream sync or initial stage generation */
  syncSource?: StageSyncSource;
  activeFilePath?: string;
  /** Current transient Stage 3 preview context so AI knows active view state, theme polarity, and viewport */
  previewContext?: PrototypePreviewContext;
  sketchPngBase64?: string;
  referenceImages?: ReferenceImageAttachment[];
  contextRefs?: ContextChipRef[];
  quotedContext?: string;
  annotation?: {
    tool: string;
    note: string;
    bounds: { x: number; y: number; width: number; height: number } | null;
    screenshotBase64?: string;
    targetedElements?: AnnotationTargetedElement[];
  };
  /** Active Stage 2 Excalidraw selected element IDs for localized wireframe refinement */
  selectedSketchElementIds?: string[];
  /** Bounded 1-round automatic first-frame self-healing pass marker */
  isAutoHealPass?: boolean;
  /** Server-verified triggering workspace actor context for RBAC & official-lock governance */
  actor?: VersionActorInfo;
  byok?: ByokProviderConfig;
  /** Active UI language preference so the Agent replies and authors copy in the matching language */
  locale?: UiLocale;
}

export interface AgentTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface AgentRunResponse {
  project: ProjectRecord;
  reply: string;
  thinking?: string;
  toolSteps?: AgentToolStepRecord[];
  agentBadge: string;
  actionsTaken: string[];
  stageProposal?: StageActionProposal;
  catalog?: AssetCatalog;
  createdDesignSystems?: DesignSystemCatalogItem[];
  /** True when the turn created or updated workspace resources / Brand Kits (e.g. live URL Brand Kit extraction) */
  resourcesMutated?: boolean;
  createdResourceCount?: number;
  createdBrandKitId?: string;
  modelUsed: string;
  mode: 'live-llm';
  switchStage?: StageMode;
  tokenUsage?: AgentTokenUsage;
}

export interface ActiveAgentPendingUser {
  prompt: string;
  displayPrompt?: string;
  syncSource?: StageSyncSource;
  attachments?: ReferenceImageAttachment[];
  contextRefs?: ContextChipRef[];
  quotedContext?: string;
}

export type AgentRunLifecycleStatus = 'running' | 'completed' | 'error' | 'aborted' | 'interrupted';

export interface StreamingHtmlPreviewFrame {
  toolCallId: string;
  filePath: string;
  html: string;
  done?: boolean;
}

export interface ActiveAgentRunSnapshot {
  runId: string;
  projectId: string;
  workspaceId: string;
  stage: StageMode;
  status: AgentRunLifecycleStatus;
  startedAt: number;
  updatedAt: number;
  pendingUser: ActiveAgentPendingUser;
  thinking: string;
  toolSteps: AgentToolStepRecord[];
  text: string;
  agentBadge?: string;
  modelUsed?: string;
  baseProject?: ProjectRecord;
  latestProject?: ProjectRecord;
  latestCatalog?: AssetCatalog;
  /** Live partial write_html preview while HTML/CSS is still streaming */
  streamingHtmlPreview?: StreamingHtmlPreviewFrame;
  finalResponse?: AgentRunResponse;
  error?: string;
  errorCode?: 'MODEL_NOT_CONFIGURED' | 'MODEL_ERROR';
}

export type AgentStreamEvent =
  | {
      type: 'run_started';
      runId: string;
      projectId: string;
      stage: StageMode;
      startedAt: number;
      agentBadge?: string;
      modelUsed?: string;
    }
  | { type: 'run_snapshot'; snapshot: ActiveAgentRunSnapshot }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'tool_start'; step: AgentToolStepRecord }
  | { type: 'tool_done'; step: AgentToolStepRecord }
  | { type: 'text_delta'; delta: string }
  | {
      type: 'html_preview_delta';
      toolCallId: string;
      filePath: string;
      html: string;
      done?: boolean;
    }
  | { type: 'project_update'; project: ProjectRecord; switchStage?: StageMode }
  | {
      type: 'catalog_update';
      catalog: AssetCatalog;
      designSystem?: DesignSystemCatalogItem;
      action?: 'created' | 'updated';
      resourcesMutated?: boolean;
      createdResourceCount?: number;
      createdBrandKitId?: string;
    }
  | {
      type: 'resources_update';
      action:
        | 'resource_created'
        | 'resource_updated'
        | 'brand_kit_created'
        | 'brand_kit_updated';
      resource?: WorkspaceResourceRecord;
      brandKit?: WorkspaceBrandKitRecord;
    }
  | { type: 'done'; response: AgentRunResponse }
  | { type: 'aborted'; runId: string }
  | {
      type: 'error';
      message: string;
      code?: 'MODEL_NOT_CONFIGURED' | 'MODEL_ERROR';
      agentBadge?: string;
      modelUsed?: string;
    };

export interface CreateCustomDesignSystemRequest {
  /** Clone an existing built-in or custom design system into a new editable custom copy */
  cloneFromSlug?: string;
  name?: string;
  slugHint?: string;
  category?: string;
  description?: string;
  tags?: string[] | null;
  source?: DesignSystemSourceMeta | null;
  accentColor?: string;
  bgColor?: string;
  surfaceColor?: string;
  inkColor?: string;
  mutedColor?: string;
  borderColor?: string;
  accentOnColor?: string;
  radiusPx?: number;
  styleMood?: 'minimal' | 'editorial' | 'bold' | 'dark' | 'soft';
  fontDisplay?: string;
  fontBody?: string;
  fontMono?: string;
  linkedResources?: DesignSystemLinkedResources | null;
  officialLocked?: boolean;
  deprecated?: boolean;
  licenseType?: ResourceLicenseType;
  designMd?: string;
  tokensCss?: string;
  /** Skip secondary LLM enrichment call when the caller (e.g. Idea Agent) already authored tokens & DESIGN.md */
  skipLlmEnrichment?: boolean;
  referenceImageBase64?: string;
  byok?: ByokProviderConfig;
  /** Active UI language preference so the Agent replies and authors copy in the matching language */
  locale?: UiLocale;
}

export interface UpdateCustomDesignSystemRequest {
  slug: string;
  name?: string;
  category?: string;
  description?: string;
  tags?: string[] | null;
  source?: DesignSystemSourceMeta | null;
  accentColor?: string;
  bgColor?: string;
  surfaceColor?: string;
  inkColor?: string;
  mutedColor?: string;
  borderColor?: string;
  accentOnColor?: string;
  radiusPx?: number;
  styleMood?: 'minimal' | 'editorial' | 'bold' | 'dark' | 'soft';
  fontDisplay?: string;
  fontBody?: string;
  fontMono?: string;
  linkedResources?: DesignSystemLinkedResources | null;
  officialLocked?: boolean;
  deprecated?: boolean;
  licenseType?: ResourceLicenseType;
  designMd?: string;
  tokensCss?: string;
}

export interface WebsiteDetectedSvgAsset {
  name: string;
  svg: string;
  viewBox?: string;
}

export interface WebsiteDetectedWebFontAsset {
  family: string;
  url?: string;
  format?: string;
  weight?: string;
  style?: 'normal' | 'italic';
}

export interface WebsiteDetectedBrandAssets {
  logoSvg?: WebsiteDetectedSvgAsset;
  icons: WebsiteDetectedSvgAsset[];
  webFonts: WebsiteDetectedWebFontAsset[];
}

export interface ExtractWebsiteDesignSystemRequest {
  url: string;
  name?: string;
  category?: string;
  /** When true, returns extracted draft + evidence without persisting */
  previewOnly?: boolean;
  /** When true (and previewOnly is false), also persists detected SVG Logo, SVG icon-pack, WebFont, and a draft Brand Kit tagged internal-demo */
  saveAsBrandKit?: boolean;
  /** Optional user token edits applied from the preview modal before saving */
  draftOverrides?: Partial<
    Pick<
      WebsiteDesignExtractionDraft,
      | 'name'
      | 'category'
      | 'description'
      | 'accentColor'
      | 'bgColor'
      | 'surfaceColor'
      | 'inkColor'
      | 'mutedColor'
      | 'borderColor'
      | 'radiusPx'
      | 'tokensCss'
      | 'designMd'
    >
  >;
  /** When true (default), enriches DESIGN.md & naming with configured workspace model if available */
  useAiEnhancement?: boolean;
  byok?: ByokProviderConfig;
  /** Active UI language preference so the Agent replies and authors copy in the matching language */
  locale?: UiLocale;
}

export interface WebsiteDesignExtractionEvidence {
  sourceUrl: string;
  finalUrl: string;
  hostname: string;
  pageTitle?: string;
  metaDescription?: string;
  themeColor?: string;
  stylesheetsAnalyzed: number;
  cssVarsFound: number;
  detectedFonts: string[];
  detectedColors: string[];
  detectedRadiiPx: number[];
  /** Candidate brand SVG logo, recurring SVG icons, and @font-face WebFont URLs discovered on the page */
  detectedAssets?: WebsiteDetectedBrandAssets;
  llmEnhanced: boolean;
  /** How the page was analyzed: real headless browser rendering vs static HTML/CSS fetch */
  captureMode?: 'browser' | 'static';
  /** Whether a real rendered viewport screenshot was analyzed alongside DOM computed styles */
  screenshotAnalyzed?: boolean;
  /** Whether a multimodal vision model inspected the rendered screenshot */
  visionEnhanced?: boolean;
  /** Optional non-fatal note when browser capture degraded to static HTML/CSS analysis */
  captureNote?: string;
}

export interface WebsiteDesignExtractionDraft {
  name: string;
  slugHint: string;
  category: string;
  description: string;
  tags: string[];
  styleMood: 'minimal' | 'editorial' | 'bold' | 'dark' | 'soft';
  accentColor: string;
  bgColor: string;
  surfaceColor: string;
  inkColor: string;
  mutedColor: string;
  borderColor: string;
  accentOnColor: string;
  radiusPx: number;
  fontDisplay: string;
  fontBody: string;
  tokensCss: string;
  designMd: string;
  sourceUrl: string;
}

export interface ExtractWebsiteDesignSystemResponse {
  draft: WebsiteDesignExtractionDraft;
  evidence: WebsiteDesignExtractionEvidence;
  previewSpecimenHtml?: string;
  designSystem?: DesignSystemCatalogItem;
  catalog?: AssetCatalog;
  createdBrandKit?: WorkspaceBrandKitRecord;
  createdResources?: WorkspaceResourceRecord[];
}

export type ImportDesignSystemFormat =
  | 'auto'
  | 'hidesign-json'
  | 'w3c-dtcg'
  | 'css-tokens'
  | 'tailwind-config'
  | 'design-md'
  | 'bundle-files';

export interface ImportDesignSystemFileInput {
  name: string;
  content: string;
}

export interface ImportDesignSystemRequest {
  /** Single pasted text payload (JSON / CSS / DESIGN.md / Tailwind) */
  content?: string;
  /** Optional filename hint when pasting single payload */
  fileName?: string;
  /** Multiple dropped/uploaded files (e.g. DESIGN.md + tokens.css + manifest.json) */
  files?: ImportDesignSystemFileInput[];
  /** Optional remote URL to fetch and import directly */
  url?: string;
  format?: ImportDesignSystemFormat;
  nameOverride?: string;
  categoryOverride?: string;
  /** When true, parses and validates without saving */
  previewOnly?: boolean;
  /** Optional indices (0-based) to import when confirming a subset of a batch */
  selectedIndices?: number[];
}

export interface ParsedImportDesignSystemDraft {
  name: string;
  slugHint?: string;
  category: string;
  description: string;
  tags: string[];
  styleMood: 'minimal' | 'editorial' | 'bold' | 'dark' | 'soft';
  swatch: {
    accent: string;
    bg: string;
    ink: string;
  };
  tokensCss: string;
  designMd: string;
  detectedFormat: Exclude<ImportDesignSystemFormat, 'auto'>;
  sourceUrl?: string;
  upstreamSlug?: string;
  linkedResources?: DesignSystemLinkedResources;
  embeddedResources?: import('./resourceLibrary').EmbeddedDesignSystemResourceBundle[];
}

export interface ImportDesignSystemResponse {
  detectedFormat: string;
  drafts: ParsedImportDesignSystemDraft[];
  warnings: string[];
  imported?: DesignSystemCatalogItem[];
  catalog?: AssetCatalog;
}

export interface DesignSystemSubscriptionRecord {
  id: string;
  workspaceId: string;
  name: string;
  url: string;
  description?: string;
  categoryOverride?: string;
  autoSync?: boolean;
  status: 'idle' | 'synced' | 'error';
  lastSyncedAt?: string;
  lastError?: string;
  itemCount: number;
  syncedSlugs: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateDesignSystemSubscriptionRequest {
  name?: string;
  url: string;
  categoryOverride?: string;
  autoSync?: boolean;
}

export interface UpdateDesignSystemSubscriptionRequest {
  id: string;
  name?: string;
  url?: string;
  description?: string | null;
  categoryOverride?: string | null;
  autoSync?: boolean;
  resync?: boolean;
}

export interface DesignSystemSubscriptionSyncResult {
  subscription: DesignSystemSubscriptionRecord;
  created: DesignSystemCatalogItem[];
  updated: DesignSystemCatalogItem[];
  warnings: string[];
}

export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'viewer';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  /** User's preferred UI & outbound email language ('zh' | 'en') */
  preferredLocale?: UiLocale;
  workspaceId: string;
  workspaceName: string;
  role: WorkspaceRole;
  /** True when this user is the effective owner of the active workspace (owner role or workspace ownerUserId) */
  isWorkspaceOwner?: boolean;
  /** Server-computed effective RBAC permissions inside the active workspace */
  permissions?: WorkspacePermission[];
  isGuest?: boolean;
  authSource?: AuthSource;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  ownerUserId?: string;
  role: WorkspaceRole;
  isOwner: boolean;
  isCurrent: boolean;
  isDefaultShared?: boolean;
  memberCount: number;
  projectCount: number;
  createdAt: string;
  updatedAt?: string;
}

export interface WorkspaceMemberInfo {
  userId: string;
  email: string;
  name: string;
  avatarUrl?: string;
  role: WorkspaceRole;
  isOwner: boolean;
  isSelf: boolean;
  joinedAt: string;
}

export interface WorkspaceInviteInfo {
  id: string;
  workspaceId: string;
  code: string;
  role: WorkspaceRole;
  createdByUserId: string;
  createdByName?: string;
  maxUses: number | null;
  usesCount: number;
  expiresAt: string | null;
  createdAt: string;
  isExpired: boolean;
  isExhausted: boolean;
}

export interface UserSessionInfo {
  id: string;
  workspaceId: string;
  workspaceName: string;
  isCurrent: boolean;
  createdAt: string;
  expiresAt: string;
}

export interface UsageSummaryRecord {
  workspaceId: string;
  windowDate: string;
  agentRuns: number;
  estimatedTokens: number;
  /** Explicit positive integer daily cap, or null when unlimited (default). */
  dailyRunLimit: number | null;
  /** Remaining runs today when dailyRunLimit is configured, or null when unlimited. */
  remainingRuns: number | null;
}

/**
 * Parses `HIDESIGN_DAILY_RUN_LIMIT`.
 * Unset, empty, non-numeric, or <= 0 (after Math.floor) disables the daily cap (returns null).
 * Only an explicit positive integer (floored) enables 429 daily run quota enforcement.
 */
export function parseDailyRunLimit(raw: string | undefined | null): number | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const floored = Math.floor(parsed);
  return floored > 0 ? floored : null;
}

export function isDailyRunQuotaExceeded(
  usage: Pick<UsageSummaryRecord, 'dailyRunLimit' | 'remainingRuns'>
): boolean {
  return (
    usage.dailyRunLimit != null &&
    Number.isFinite(usage.dailyRunLimit) &&
    usage.dailyRunLimit > 0 &&
    usage.remainingRuns != null &&
    Number.isFinite(usage.remainingRuns) &&
    usage.remainingRuns <= 0
  );
}

export type ModelRoutingRole = 'fast' | 'flagship' | 'both';

export interface SavedModelProfile {
  id: string;
  provider: AiProviderId;
  model: string;
  baseUrl?: string;
  keyPreview: string;
  visionSupported?: boolean;
  visionOverride?: boolean;
  /** Optional explicit smart-routing role ('fast' for Q&A/shuffle, 'flagship' for prototype coding) */
  routingRole?: ModelRoutingRole;
  /** When true, exclude this profile from automatic 429/5xx failover */
  failoverDisabled?: boolean;
  updatedAt: string;
}

export interface ByokVaultStatus {
  configured: boolean;
  provider?: AiProviderId;
  model?: string;
  baseUrl?: string;
  keyPreview?: string;
  visionSupported?: boolean;
  /** Persisted explicit or probed vision setting (undefined = auto) */
  visionOverride?: boolean;
  updatedAt?: string;
  /** Active saved model profile id (`${provider}::${model}`) */
  activeModelId?: string;
  /** Optional saved profile id designated for fast Q&A / tension shuffle tasks */
  fastModelId?: string;
  /** Optional saved profile id designated for flagship prototype coding tasks */
  flagshipModelId?: string;
  /** Whether 429/5xx automatic failover across configured saved models is active */
  autoFailoverEnabled?: boolean;
  /** Strictly user-saved models in this workspace (never hardcoded presets) */
  savedModels?: SavedModelProfile[];
}

export interface ByokConnectivityTestResult {
  ok: boolean;
  provider: AiProviderId;
  model: string;
  visionSupported: boolean;
  visionSource?: 'probed' | 'manual' | 'heuristic';
  latencyMs?: number;
  replyPreview?: string;
  error?: string;
  hint?: string;
}

export interface FreeformSketchElement {
  type: 'rectangle' | 'ellipse' | 'diamond' | 'arrow' | 'line' | 'text';
  x: number;
  y: number;
  width?: number;
  height?: number;
  points?: Array<[number, number]>;
  label?: string;
  text?: string;
  strokeColor?: string;
  textColor?: string;
  backgroundColor?: string;
  fillStyle?: SketchFillStyle;
  strokeStyle?: SketchStrokeStyle;
  strokeWidth?: number;
  roughness?: number;
  opacity?: number;
  fontSize?: number;
  fontFamily?: SketchFontFamilyPreset | number;
  textAlign?: SketchTextAlign;
  verticalAlign?: SketchVerticalAlign;
  roundness?: boolean;
  startArrowhead?: SketchArrowhead;
  endArrowhead?: SketchArrowhead;
}

export interface TensionShuffleJobSnapshot {
  jobId: string;
  projectId: string;
  workspaceId: string;
  tensionId: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  updatedAt: number;
  card?: TensionCard;
  error?: string;
}

export interface HiDesignEmbeddedCustomDesignSystem {
  slug: string;
  manifest: DesignSystemCatalogItem;
  designMd: string;
  tokensCss: string;
  componentsHtml: string;
}

export interface HiDesignEmbeddedCasBlob {
  sha256: string;
  mimeType: string;
  byteSize: number;
  base64: string;
}

export interface HiDesignEmbeddedResource {
  id: string;
  /** True when originally an L1 project-temporary resource in the source workspace */
  projectScoped?: boolean;
  kind: WorkspaceResourceKind;
  name: string;
  slug: string;
  uri: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  darkVariantSha256?: string;
  darkVariantMimeType?: string;
  darkVariantByteSize?: number;
  posterDataUrl?: string;
  licenseType: ResourceLicenseType;
  licenseNote?: string;
  version?: number;
  history?: WorkspaceResourceHistoryEntry[];
  metaJson: WorkspaceResourceMeta;
}

export interface HiDesignEmbeddedBrandKit {
  id: string;
  name: string;
  slug: string;
  description: string;
  designSystemSlug?: string;
  resourceUris: string[];
  tags?: string[];
}

export interface HiDesignEmbeddedResourceBundle {
  resources: HiDesignEmbeddedResource[];
  blobs: HiDesignEmbeddedCasBlob[];
  brandKit?: HiDesignEmbeddedBrandKit;
}

export interface HiDesignProjectArchiveV1 {
  format: 'hidesign-project-archive/v1';
  appVersion: string;
  exportedAt: string;
  project: Omit<ProjectRecord, 'workspaceId' | 'deletedAt' | 'listSummaryOnly'>;
  customDesignSystem?: HiDesignEmbeddedCustomDesignSystem;
  resourceBundle?: HiDesignEmbeddedResourceBundle;
}

export type PersonalAccessTokenScope = 'read' | 'write';

export interface PersonalAccessTokenSummary {
  id: string;
  name: string;
  tokenPrefix: string;
  userId: string;
  workspaceId: string;
  scopes: PersonalAccessTokenScope[];
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export type WorkspaceBrandAssetKind = 'logo' | 'image' | 'font';

export interface WorkspaceBrandAssetRecord {
  id: string;
  workspaceId: string;
  kind: WorkspaceBrandAssetKind;
  name: string;
  slug: string;
  mimeType: string;
  byteSize: number;
  fontFamily?: string;
  fontWeight?: string;
  fontStyle?: string;
  dataUrl: string;
  createdByUserId?: string;
  createdByName?: string;
  createdAt: string;
  updatedAt: string;
}

export * from './sketchSemantic';
export * from './sketchFreedrawNormalizer';
export * from './stageWorkflow';
export * from './designerTools';
export * from './sketchSanitizer';
export * from './antiSlopLint';
export * from './versionDiff';
export * from './wireframeConfig';
export * from './designSystemTokens';
export * from './designSystemTaxonomy';
export * from './prototypeTheme';
export * from './prototypeScreens';
export * from './permissions';
export * from './collabCrdt';
export * from './mentions';
export * from './ideaFeatureCopy';
export * from './showcaseBlueprints';
export * from './resourceLibrary';
export * from './i18nRuntime';
