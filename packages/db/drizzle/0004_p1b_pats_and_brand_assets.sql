-- P1-B: Personal Access Tokens (PAT) for online /api/mcp Handoff Server & Workspace Brand Media/Font Assets
-- Uses workspace_id TEXT DEFAULT 'ws-demo' without hard FK to users/workspaces so all 3 auth modes
-- (none | password | accounts) work identically on PostgreSQL; cascade cleanup runs in cascadeCleanupWorkspaceData.

CREATE TABLE IF NOT EXISTS personal_access_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  name TEXT NOT NULL,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT 'ws-demo',
  scopes_json JSONB NOT NULL DEFAULT '["read"]'::jsonb,
  last_used_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pats_workspace ON personal_access_tokens(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pats_user ON personal_access_tokens(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_brand_assets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws-demo',
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  font_family TEXT,
  font_weight TEXT,
  font_style TEXT,
  data_url TEXT NOT NULL,
  created_by_user_id TEXT,
  created_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_brand_assets_workspace ON workspace_brand_assets(workspace_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_brand_assets_workspace_slug ON workspace_brand_assets(workspace_id, slug);
