-- Milestone 3: voice usage accounting.
--
-- What this table holds: WHO transcribed, WHEN, for HOW LONG, on WHICH model.
-- What it deliberately does NOT hold: the audio, the transcript, the resulting
-- intent text, or any model output. Metering must never become a second copy
-- of the user's communications — the columns below are the whole record, and
-- there is no content column to fill in later by accident.
--
-- Same isolation contract as every other tenant table: RLS ENABLED + FORCED,
-- composite FK to users, runtime role xaviour_app (NOBYPASSRLS).

CREATE TABLE IF NOT EXISTS voice_usage (
  tenant_id        TEXT NOT NULL,
  id               UUID NOT NULL DEFAULT gen_random_uuid(),
  user_id          TEXT NOT NULL,
  model            TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL CHECK (duration_seconds >= 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

-- The allowance query is "this user, since a timestamp" — index for exactly that.
CREATE INDEX IF NOT EXISTS voice_usage_window_idx
  ON voice_usage (tenant_id, user_id, created_at DESC);

ALTER TABLE voice_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_usage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON voice_usage;
CREATE POLICY tenant_isolation ON voice_usage
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON voice_usage TO xaviour_app;
