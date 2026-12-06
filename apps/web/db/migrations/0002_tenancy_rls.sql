-- Phase 2: formal tenant/user schema, durable-minimal product tables, and
-- Row Level Security on EVERY tenant-bearing table. Forward-only, idempotent,
-- non-destructive: existing google_accounts rows (real Phase 1 connections)
-- are preserved and retro-linked to tenants/users derived from them.
--
-- Roles: this migration runs as the local admin/owner. The RUNTIME app
-- connects as `xaviour_app` — LOGIN, NOT owner, NO BYPASSRLS — so FORCEd
-- policies bind it unconditionally. Tenant context arrives per transaction
-- via SET LOCAL app.tenant_id / app.user_id (set_config(..., true)); a query
-- without context sees zero tenant rows (current_setting returns NULL).

-- ── identity ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tenants (
  id         TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  tenant_id  TEXT NOT NULL REFERENCES tenants(id),
  id         TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)   -- composite: a user exists only inside its tenant
);

-- Retro-fill identity rows from existing Phase 1 connections (non-destructive).
INSERT INTO tenants (id)
  SELECT DISTINCT tenant_id FROM google_accounts
  ON CONFLICT (id) DO NOTHING;
INSERT INTO users (tenant_id, id)
  SELECT DISTINCT tenant_id, user_id FROM google_accounts
  ON CONFLICT (tenant_id, id) DO NOTHING;

-- ── strengthen google_accounts (Phase 1 table — forward changes only) ──────
-- Composite uniqueness so child tables can FK on (tenant_id, id): a row can
-- never be re-parented across tenants without every child breaking.
DO $$ BEGIN
  ALTER TABLE google_accounts ADD CONSTRAINT google_accounts_tenant_id_id_uniq UNIQUE (tenant_id, id);
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE google_accounts
    ADD CONSTRAINT google_accounts_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE google_accounts
    ADD CONSTRAINT google_accounts_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── durable-minimal product tables (Google object IDs + derived state; no bodies) ──
CREATE TABLE IF NOT EXISTS message_refs (
  tenant_id            TEXT NOT NULL,
  google_account_id    UUID NOT NULL,
  id                   TEXT NOT NULL,          -- Gmail message id
  thread_id            TEXT NOT NULL,
  from_name            TEXT NOT NULL DEFAULT '',
  from_email           TEXT NOT NULL DEFAULT '',
  subject              TEXT NOT NULL DEFAULT '',
  received_at          TIMESTAMPTZ,
  in_inbox             BOOLEAN NOT NULL DEFAULT false,
  unread               BOOLEAN NOT NULL DEFAULT false,
  sent_by_me           BOOLEAN NOT NULL DEFAULT false,
  has_list_unsubscribe BOOLEAN NOT NULL DEFAULT false,
  is_from_no_reply     BOOLEAN NOT NULL DEFAULT false,
  category             TEXT,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, google_account_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS sync_state (
  tenant_id         TEXT NOT NULL,
  google_account_id UUID NOT NULL,
  history_id        TEXT,
  index_complete    BOOLEAN NOT NULL DEFAULT false,
  total_estimate    INTEGER NOT NULL DEFAULT 0,
  built_at          TIMESTAMPTZ,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, google_account_id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS decisions (
  tenant_id         TEXT NOT NULL,
  user_id           TEXT NOT NULL,
  google_account_id UUID,
  entry_id          TEXT NOT NULL,             -- "<action>:<messageId>" (ledger key)
  message_id        TEXT NOT NULL,
  thread_id         TEXT NOT NULL DEFAULT '',
  family            TEXT NOT NULL DEFAULT '',
  subject           TEXT NOT NULL DEFAULT '',
  proposed_action   TEXT NOT NULL,
  signals           JSONB NOT NULL DEFAULT '[]',
  confidence        TEXT NOT NULL DEFAULT '',
  rule_applied      TEXT,
  recommended_at    TIMESTAMPTZ,
  user_response     JSONB,
  rule_learned      TEXT,
  executed          JSONB,
  undone            JSONB,
  ai                JSONB,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entry_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS action_audit (
  tenant_id         TEXT NOT NULL,
  user_id           TEXT NOT NULL,
  google_account_id UUID,
  audit_id          TEXT NOT NULL,
  at                TIMESTAMPTZ NOT NULL,
  action            TEXT NOT NULL,
  requested_by      TEXT NOT NULL DEFAULT 'user',
  user_confirmed    BOOLEAN NOT NULL DEFAULT false,
  requested_ids     JSONB NOT NULL DEFAULT '[]',
  executed_ids      JSONB NOT NULL DEFAULT '[]',
  skipped           JSONB NOT NULL DEFAULT '[]',
  label_id          TEXT,
  label_name        TEXT,
  reversible        BOOLEAN NOT NULL DEFAULT true,
  undo_of_audit_id  TEXT,
  undone_at         TIMESTAMPTZ,
  note              TEXT,
  PRIMARY KEY (tenant_id, audit_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS learned_rules (
  tenant_id  TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  rule_id    TEXT NOT NULL,
  target     JSONB NOT NULL,
  verdict    TEXT NOT NULL,
  reason     TEXT NOT NULL DEFAULT '',
  origin     TEXT NOT NULL DEFAULT '',
  source     TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, rule_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS sender_profiles (
  tenant_id         TEXT NOT NULL,
  google_account_id UUID NOT NULL,
  key               TEXT NOT NULL,             -- sender mailbox or domain
  profile           JSONB NOT NULL,
  built_at          TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, google_account_id, key),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS pending_decisions (
  tenant_id         TEXT NOT NULL,
  user_id           TEXT NOT NULL,
  google_account_id UUID,
  message_id        TEXT NOT NULL,
  thread_id         TEXT NOT NULL DEFAULT '',
  sender            TEXT NOT NULL DEFAULT '',
  from_email        TEXT NOT NULL DEFAULT '',
  subject           TEXT NOT NULL DEFAULT '',
  received_at       TIMESTAMPTZ,
  lane              TEXT NOT NULL,
  decision          JSONB NOT NULL,
  PRIMARY KEY (tenant_id, message_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS actionable_states (
  tenant_id     TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  family_key    TEXT NOT NULL,
  state         TEXT NOT NULL,
  changed_at    TIMESTAMPTZ,
  history       JSONB NOT NULL DEFAULT '[]',
  snoozed_until TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, family_key),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

-- ── Row Level Security: ENABLE + FORCE on every tenant-bearing table ───────
-- One policy per table: rows visible/writable ONLY when the transaction's
-- app.tenant_id matches. No context (NULL) → no rows. Applies to reads AND
-- writes (WITH CHECK blocks inserting/moving rows into another tenant).
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'google_accounts','message_refs','sync_state','decisions','action_audit',
    'learned_rules','sender_profiles','pending_decisions','actionable_states','users'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END $$;

-- tenants has no tenant_id column; the app may read only its own tenant row.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_self ON tenants;
CREATE POLICY tenant_self ON tenants
  USING (id = current_setting('app.tenant_id', true))
  WITH CHECK (id = current_setting('app.tenant_id', true));

-- ── runtime role: no ownership, no BYPASSRLS ───────────────────────────────
DO $$ BEGIN
  CREATE ROLE xaviour_app LOGIN;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER ROLE xaviour_app NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE xaviour_local TO xaviour_app;
GRANT USAGE ON SCHEMA public TO xaviour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  tenants, users, google_accounts, message_refs, sync_state, decisions,
  action_audit, learned_rules, sender_profiles, pending_decisions,
  actionable_states
TO xaviour_app;
