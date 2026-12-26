-- P0-C: Precomputed lightweight ProjectListSummary column & workspace pagination index
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS summary_json JSONB;

CREATE INDEX IF NOT EXISTS idx_projects_workspace_updated_id
  ON projects (workspace_id, updated_at DESC, id DESC);
