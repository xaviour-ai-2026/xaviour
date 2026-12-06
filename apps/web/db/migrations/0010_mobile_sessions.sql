-- Phase 2B: native iOS sign-in.
--
-- 1. google_accounts.oauth_client — WHICH OAuth client issued the stored
--    refresh token. A refresh token is bound to its client, so the broker must
--    refresh an iOS-issued token with the iOS client id (installed-app client,
--    no secret) and a web-issued one with the web client id + secret. Existing
--    rows are web by construction. Additive and backwards compatible.
--
-- 2. mobile_sessions — opaque, server-side revocable sessions for the phone.
--    The device holds only a random token; the table stores its SHA-256. The
--    lookup by hash happens BEFORE the tenant is known, so the policy admits a
--    row whose hash equals the transaction-local app.mobile_token_hash in
--    addition to the usual tenant match. Nothing else can read across tenants.
--    No Google material, no content — identity, expiry and revocation only.

ALTER TABLE google_accounts
  ADD COLUMN IF NOT EXISTS oauth_client TEXT NOT NULL DEFAULT 'web'
  CHECK (oauth_client IN ('web', 'ios'));

CREATE TABLE IF NOT EXISTS mobile_sessions (
  tenant_id    TEXT NOT NULL,
  id           UUID NOT NULL DEFAULT gen_random_uuid(),
  user_id      TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  client       TEXT NOT NULL DEFAULT 'ios',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

CREATE INDEX IF NOT EXISTS mobile_sessions_user_idx
  ON mobile_sessions (tenant_id, user_id, created_at DESC);

ALTER TABLE mobile_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobile_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON mobile_sessions;
CREATE POLICY tenant_isolation ON mobile_sessions
  USING (
    tenant_id = current_setting('app.tenant_id', true)
    OR token_hash = current_setting('app.mobile_token_hash', true)
  )
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON mobile_sessions TO xaviour_app;
