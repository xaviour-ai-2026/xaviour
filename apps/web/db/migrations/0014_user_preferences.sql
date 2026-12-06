-- User preferences (2026-09-26): the explicit Xaviour language choice, per user.
--
-- Why a column on users (not sync_state.meta): the preference belongs to the
-- person, must exist before any Google account is connected (onboarding, the
-- access gate) and must read the same on web and iOS. sync_state.meta is per
-- connected Google account and does not exist until Gmail is connected.
--
-- Content policy: small allow-listed settings only — today
--   {"locale":"es-ES","language":"es","languageSource":"explicit"}
-- Inferred languages (browser / mailbox) are NEVER stored here; they are
-- re-derived per request. The app validates every key on read and write.
--
-- Security: no policy or grant changes. users already has FORCE RLS with the
-- tenant_isolation policy (0002) and xaviour_app already holds SELECT/UPDATE on
-- it, so the new column is covered by exactly the same tenant isolation.
-- ADD COLUMN with a constant default is metadata-only (no table rewrite).

ALTER TABLE users ADD COLUMN IF NOT EXISTS preferences JSONB NOT NULL DEFAULT '{}';

-- Shape guard: always a small JSON object (defence in depth behind app validation).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_preferences_shape') THEN
    ALTER TABLE users ADD CONSTRAINT users_preferences_shape
      CHECK (jsonb_typeof(preferences) = 'object' AND octet_length(preferences::text) <= 1024);
  END IF;
END $$;
