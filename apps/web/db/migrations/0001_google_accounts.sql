-- Phase 1 token vault — LOCAL development database only (xaviour_local).
-- Entirely separate from the deployed landing-page DBs (xaviour_dev/xaviour_prod);
-- the runner (scripts/db-migrate-local.mjs) refuses to run against them.
-- Refresh tokens are stored ONLY envelope-encrypted (AES-256-GCM, DEK wrapped
-- by the KEK service, both bound to tenant/user/google_sub as AAD).

CREATE TABLE IF NOT EXISTS google_accounts (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                TEXT NOT NULL,
  user_id                  TEXT NOT NULL,
  google_sub               TEXT NOT NULL,           -- stable Google subject: THE identity key
  email                    TEXT NOT NULL,           -- display metadata, never an identity key
  encrypted_refresh_token  TEXT,                    -- base64(iv|tag|ct); NULL after disconnect
  wrapped_dek              TEXT,                    -- DEK wrapped by the KeyEncryptionService
  key_version              INTEGER,                 -- KEK version for lazy re-wrap on rotation
  granted_scopes           TEXT[] NOT NULL DEFAULT '{}',  -- what Google ACTUALLY granted
  connected_at             TIMESTAMPTZ NOT NULL,
  revoked_at               TIMESTAMPTZ,
  last_refresh_ok_at       TIMESTAMPTZ,
  reconnect_required_at    TIMESTAMPTZ,             -- set on invalid_grant; cleared on reconnect
  revoke_failed_at         TIMESTAMPTZ,             -- explicit record of a failed Google revocation
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per Google identity per tenant — duplicate-connection detection
-- happens in the vault, this index makes it impossible to race past.
CREATE UNIQUE INDEX IF NOT EXISTS google_accounts_tenant_sub_uniq
  ON google_accounts (tenant_id, google_sub);

CREATE INDEX IF NOT EXISTS google_accounts_user_idx
  ON google_accounts (tenant_id, user_id);
