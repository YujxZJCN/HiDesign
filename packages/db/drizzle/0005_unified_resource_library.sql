-- Unified Design Resource Library: CAS Binary Blobs, 9-Category Resources, Brand Kits, & Cross-Workspace Feeds/Subscriptions
-- Compatible across all 3 auth modes (none | password | accounts) with workspace_id TEXT DEFAULT 'ws-demo'.

CREATE TABLE IF NOT EXISTS cas_blobs (
  sha256 TEXT PRIMARY KEY,
  storage_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  ref_count INTEGER NOT NULL DEFAULT 1,
  zero_ref_since TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cas_blobs_zero_ref ON cas_blobs(zero_ref_since) WHERE zero_ref_since IS NOT NULL;

CREATE TABLE IF NOT EXISTS cas_blob_payloads (
  sha256 TEXT PRIMARY KEY REFERENCES cas_blobs(sha256) ON DELETE CASCADE,
  data BYTEA NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_resources (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws-demo',
  project_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  uri TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  dark_variant_sha256 TEXT,
  dark_variant_mime_type TEXT,
  dark_variant_byte_size INTEGER,
  poster_data_url TEXT,
  inline_preview_text TEXT,
  dark_inline_preview_text TEXT,
  official_locked BOOLEAN NOT NULL DEFAULT FALSE,
  deprecated BOOLEAN NOT NULL DEFAULT FALSE,
  license_type TEXT NOT NULL DEFAULT 'enterprise-licensed',
  license_note TEXT,
  source_feed_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  history_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id TEXT,
  created_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ws_resources_workspace ON workspace_resources(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ws_resources_workspace_kind ON workspace_resources(workspace_id, kind);
CREATE INDEX IF NOT EXISTS idx_ws_resources_project ON workspace_resources(workspace_id, project_id) WHERE project_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ws_resources_workspace_uri ON workspace_resources(workspace_id, COALESCE(project_id, ''), uri);

CREATE TABLE IF NOT EXISTS workspace_brand_kits (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws-demo',
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  design_system_slug TEXT,
  resource_uris_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  official_locked BOOLEAN NOT NULL DEFAULT FALSE,
  deprecated BOOLEAN NOT NULL DEFAULT FALSE,
  source_feed_id TEXT,
  created_by_user_id TEXT,
  created_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ws_brand_kits_workspace ON workspace_brand_kits(workspace_id, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ws_brand_kits_workspace_slug ON workspace_brand_kits(workspace_id, slug);

CREATE TABLE IF NOT EXISTS workspace_resource_feeds (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws-demo',
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  brand_kit_id TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'authenticated',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ws_resource_feeds_workspace ON workspace_resource_feeds(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS workspace_resource_subscriptions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws-demo',
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  auto_sync BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'idle',
  last_synced_at TIMESTAMPTZ,
  last_error TEXT,
  synced_brand_kit_id TEXT,
  synced_resource_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  item_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ws_resource_subs_workspace ON workspace_resource_subscriptions(workspace_id, updated_at DESC);
