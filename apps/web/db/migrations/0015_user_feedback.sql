-- In-app feedback (2026-09-28): early-access testers report bugs, confusing
-- behaviour, ideas and general feedback from inside Xaviour.
--
-- Additive and isolated: one new table; no existing table, policy or grant
-- changes. Content policy: the tester's own typed message plus optional SAFE
-- context (Xaviour section, app route, locale, build, platform, browser family).
-- Never email bodies/subjects, tokens, Google ids, prompts or cookies — the API
-- (server/feedback) accepts only allow-listed fields and derives identity from
-- the session.
--
-- RLS: FORCED. The runtime role may INSERT only rows for its own tenant AND
-- user (both from the transaction context the server sets), and may SELECT
-- only its own rows (RETURNING + the per-user rate limit). No UPDATE/DELETE
-- grant at all. The table owner gets a read-only policy for the operator
-- listing script (scripts/feedback-list.mjs), mirroring 0008/0013.

CREATE TABLE IF NOT EXISTS user_feedback (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         TEXT NOT NULL,
  user_id           TEXT NOT NULL,
  type              TEXT NOT NULL CHECK (type IN ('bug', 'idea', 'confusing', 'other')),
  message           TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  context_included  BOOLEAN NOT NULL DEFAULT false,
  section           TEXT CHECK (section IN ('today', 'review', 'waiting', 'people', 'tidy', 'live', 'ask', 'compose', 'settings', 'other')),
  route             TEXT CHECK (route ~ '^/[A-Za-z0-9/_-]{0,119}$'),
  locale            TEXT CHECK (locale IN ('en', 'en-IE', 'en-GB', 'en-US', 'es', 'es-ES', 'es-MX')),
  build_sha         TEXT CHECK (build_sha ~ '^[0-9a-f]{7,40}$'),
  client_platform   TEXT CHECK (client_platform IN ('desktop', 'mobile')),
  browser_family    TEXT CHECK (browser_family IN ('chrome', 'safari', 'firefox', 'edge', 'other')),
  status            TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'triaged', 'closed')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

CREATE INDEX IF NOT EXISTS user_feedback_user_idx ON user_feedback (tenant_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS user_feedback_created_idx ON user_feedback (created_at DESC);

ALTER TABLE user_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_feedback FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS feedback_own_insert ON user_feedback;
CREATE POLICY feedback_own_insert ON user_feedback FOR INSERT
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) AND user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS feedback_own_select ON user_feedback;
CREATE POLICY feedback_own_select ON user_feedback FOR SELECT
  USING (tenant_id = current_setting('app.tenant_id', true) AND user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT ON user_feedback TO xaviour_app;

-- Operator read access for the owner only (FORCE RLS binds the owner too). Read-only: no write policy.
DO $$
BEGIN
  EXECUTE format('DROP POLICY IF EXISTS feedback_owner_read ON user_feedback');
  EXECUTE format('CREATE POLICY feedback_owner_read ON user_feedback FOR SELECT TO %I USING (true)', current_user);
END $$;
