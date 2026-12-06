-- HiDesign — Workspace Design System Subscriptions (idempotent migration)
CREATE TABLE IF NOT EXISTS design_system_subscriptions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws-demo',
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  description TEXT,
  category_override TEXT,
  auto_sync BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'idle',
  last_synced_at TIMESTAMPTZ,
  last_error TEXT,
  item_count INTEGER NOT NULL DEFAULT 0,
  synced_slugs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ds_subscriptions_workspace
  ON design_system_subscriptions(workspace_id, updated_at DESC);
