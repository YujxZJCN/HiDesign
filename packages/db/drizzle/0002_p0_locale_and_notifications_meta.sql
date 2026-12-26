-- P0-B: User preferred locale for bilingual outbound emails & structured notification metadata
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS preferred_locale TEXT NOT NULL DEFAULT 'zh';

ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS meta_json JSONB;
