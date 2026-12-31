import {
  boolean,
  customType,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType() {
    return 'bytea';
  },
  toDriver(val: Buffer): Buffer {
    return Buffer.isBuffer(val) ? val : Buffer.from(val);
  },
  fromDriver(val: Buffer | Uint8Array): Buffer {
    return Buffer.isBuffer(val) ? val : Buffer.from(val);
  },
});

/**
 * Unified PostgreSQL schema for HiDesign across all 3 auth modes (`none` | `password` | `accounts`).
 * Core business tables always keep `workspace_id TEXT DEFAULT 'ws-demo'` so local, single-password,
 * shared-team, and isolated multi-account deployments share one clean data model.
 */
export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  avatarUrl: text('avatar_url'),
  preferredLocale: text('preferred_locale').notNull().default('zh'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const workspaces = pgTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  ownerUserId: text('owner_user_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const workspaceMembers = pgTable('workspace_members', {
  id: text('id').primaryKey(), // `${workspaceId}:${userId}`
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  role: text('role').notNull().default('owner'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const workspaceInvites = pgTable('workspace_invites', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  code: text('code').notNull().unique(),
  role: text('role').notNull().default('editor'),
  createdByUserId: text('created_by_user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  maxUses: integer('max_uses'),
  usesCount: integer('uses_count').notNull().default(0),
  expiresAt: timestamp('expires_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const sessions = pgTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const workspaceVaultSecrets = pgTable('workspace_vault_secrets', {
  workspaceId: text('workspace_id').primaryKey().default('ws-demo'),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  baseUrl: text('base_url'),
  encryptedApiKey: text('encrypted_api_key').notNull(),
  keyPreview: text('key_preview').notNull(),
  visionSupported: boolean('vision_supported'),
  /** Multi-model saved profiles parity with local encrypted vault.json */
  profiles: jsonb('profiles'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const workspaceUsage = pgTable('workspace_usage', {
  id: text('id').primaryKey(), // `${workspaceId}:${YYYY-MM-DD}`
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  windowDate: text('window_date').notNull(),
  agentRuns: integer('agent_runs').notNull().default(0),
  estimatedTokens: integer('estimated_tokens').notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const projects = pgTable('projects', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  shareSlug: text('share_slug').notNull().unique(),
  activeStage: text('active_stage').notNull().default('idea'),
  designSystemSlug: text('design_system_slug').notNull().default('claude'),
  productGraph: jsonb('product_graph').notNull(),
  /** Full hydrated ProjectRecord snapshot for atomic multi-stage reads/writes */
  stateJson: jsonb('state_json').notNull(),
  /** Precomputed ProjectListSummary avoiding full `state_json` reads on Home/workspace list queries */
  summaryJson: jsonb('summary_json'),
  currentHeadVersionId: text('current_head_version_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const customDesignSystems = pgTable('custom_design_systems', {
  slug: text('slug').primaryKey(),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  manifestJson: jsonb('manifest_json').notNull(),
  designMd: text('design_md').notNull(),
  tokensCss: text('tokens_css').notNull(),
  componentsHtml: text('components_html').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const designSystemSubscriptions = pgTable('design_system_subscriptions', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  name: text('name').notNull(),
  url: text('url').notNull(),
  description: text('description'),
  categoryOverride: text('category_override'),
  autoSync: boolean('auto_sync').notNull().default(false),
  status: text('status').notNull().default('idle'),
  lastSyncedAt: timestamp('last_synced_at'),
  lastError: text('last_error'),
  itemCount: integer('item_count').notNull().default(0),
  syncedSlugsJson: jsonb('synced_slugs_json').notNull().default([]),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const passwordResetTokens = pgTable('password_reset_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const notifications = pgTable('notifications', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  actorUserId: text('actor_user_id'),
  actorName: text('actor_name').notNull(),
  projectId: text('project_id'),
  projectName: text('project_name'),
  screenFilePath: text('screen_file_path'),
  commentId: text('comment_id'),
  metaJson: jsonb('meta_json'),
  readAt: timestamp('read_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const personalAccessTokens = pgTable('personal_access_tokens', {
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  tokenPrefix: text('token_prefix').notNull(),
  name: text('name').notNull(),
  userId: text('user_id').notNull(),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  scopesJson: jsonb('scopes_json').notNull().default(['read']),
  lastUsedAt: timestamp('last_used_at'),
  expiresAt: timestamp('expires_at'),
  revokedAt: timestamp('revoked_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const workspaceBrandAssets = pgTable('workspace_brand_assets', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  kind: text('kind').notNull(), // 'logo' | 'image' | 'font'
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  mimeType: text('mime_type').notNull(),
  byteSize: integer('byte_size').notNull().default(0),
  fontFamily: text('font_family'),
  fontWeight: text('font_weight'),
  fontStyle: text('font_style'),
  dataUrl: text('data_url').notNull(),
  createdByUserId: text('created_by_user_id'),
  createdByName: text('created_by_name'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const casBlobs = pgTable('cas_blobs', {
  sha256: text('sha256').primaryKey(),
  storageKey: text('storage_key').notNull(),
  mimeType: text('mime_type').notNull(),
  byteSize: integer('byte_size').notNull().default(0),
  refCount: integer('ref_count').notNull().default(1),
  zeroRefSince: timestamp('zero_ref_since'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const casBlobPayloads = pgTable('cas_blob_payloads', {
  sha256: text('sha256')
    .primaryKey()
    .references(() => casBlobs.sha256, { onDelete: 'cascade' }),
  data: bytea('data').notNull(),
});

export const workspaceResources = pgTable('workspace_resources', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  projectId: text('project_id'),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  uri: text('uri').notNull(),
  mimeType: text('mime_type').notNull(),
  byteSize: integer('byte_size').notNull().default(0),
  sha256: text('sha256').notNull(),
  darkVariantSha256: text('dark_variant_sha256'),
  darkVariantMimeType: text('dark_variant_mime_type'),
  darkVariantByteSize: integer('dark_variant_byte_size'),
  posterDataUrl: text('poster_data_url'),
  inlinePreviewText: text('inline_preview_text'),
  darkInlinePreviewText: text('dark_inline_preview_text'),
  officialLocked: boolean('official_locked').notNull().default(false),
  deprecated: boolean('deprecated').notNull().default(false),
  licenseType: text('license_type').notNull().default('enterprise-licensed'),
  licenseNote: text('license_note'),
  sourceFeedId: text('source_feed_id'),
  version: integer('version').notNull().default(1),
  historyJson: jsonb('history_json').notNull().default([]),
  metaJson: jsonb('meta_json').notNull().default({}),
  createdByUserId: text('created_by_user_id'),
  createdByName: text('created_by_name'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const workspaceBrandKits = pgTable('workspace_brand_kits', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  description: text('description').notNull().default(''),
  designSystemSlug: text('design_system_slug'),
  resourceUrisJson: jsonb('resource_uris_json').notNull().default([]),
  tagsJson: jsonb('tags_json').notNull().default([]),
  isDefault: boolean('is_default').notNull().default(false),
  officialLocked: boolean('official_locked').notNull().default(false),
  deprecated: boolean('deprecated').notNull().default(false),
  sourceFeedId: text('source_feed_id'),
  createdByUserId: text('created_by_user_id'),
  createdByName: text('created_by_name'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const workspaceResourceFeeds = pgTable('workspace_resource_feeds', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  brandKitId: text('brand_kit_id').notNull(),
  visibility: text('visibility').notNull().default('authenticated'),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const workspaceResourceSubscriptions = pgTable('workspace_resource_subscriptions', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().default('ws-demo'),
  name: text('name').notNull(),
  url: text('url').notNull(),
  autoSync: boolean('auto_sync').notNull().default(true),
  status: text('status').notNull().default('idle'),
  lastSyncedAt: timestamp('last_synced_at'),
  lastError: text('last_error'),
  syncedBrandKitId: text('synced_brand_kit_id'),
  syncedResourceIdsJson: jsonb('synced_resource_ids_json').notNull().default([]),
  itemCount: integer('item_count').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

