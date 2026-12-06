-- Phase 3: typed action engine — proposals, confirmations, executions.
-- These are SECURITY records (authorization, confirmation consumption,
-- idempotency reservation, external-call state): they are written
-- synchronously inside committed tenant transactions, never through the
-- Phase 2 write-behind queue used for derived UI state.
--
-- Same isolation contract as Phase 2: RLS ENABLED + FORCED, composite FKs so
-- a proposal/confirmation/execution can never straddle two tenants, runtime
-- role xaviour_app (NOBYPASSRLS) only.

CREATE TABLE IF NOT EXISTS action_proposals (
  tenant_id             TEXT NOT NULL,
  id                    UUID NOT NULL DEFAULT gen_random_uuid(),
  user_id               TEXT NOT NULL,
  google_account_id     UUID NOT NULL,
  action_type           TEXT NOT NULL,          -- closed vocabulary (server/actions/types.ts)
  resource_type         TEXT NOT NULL,          -- gmail_message | gmail_thread | calendar_event | none
  resource_refs         JSONB NOT NULL DEFAULT '[]',
  params                JSONB NOT NULL DEFAULT '{}',   -- normalized + schema-validated
  policy_decision       TEXT NOT NULL,
  confirmation_required BOOLEAN NOT NULL,
  origin                TEXT NOT NULL,          -- user | ai_recommendation | system
  ai_used               BOOLEAN NOT NULL DEFAULT false,
  ai_model              TEXT,
  ai_confidence         INTEGER,
  evidence              JSONB NOT NULL DEFAULT '[]',   -- deterministic signals only
  status                TEXT NOT NULL DEFAULT 'PROPOSED',
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at            TIMESTAMPTZ NOT NULL,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id)           REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS action_proposals_user_idx ON action_proposals (tenant_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS action_confirmations (
  tenant_id     TEXT NOT NULL,
  id            UUID NOT NULL DEFAULT gen_random_uuid(),
  user_id       TEXT NOT NULL,
  proposal_id   UUID NOT NULL,
  action_type   TEXT NOT NULL,           -- pinned at creation: cannot be moved to another action
  method        TEXT NOT NULL,           -- explicit_ui | explicit_rule
  confirmed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  consumed_at   TIMESTAMPTZ,             -- single-use: set when an execution consumes it
  consumed_by   UUID,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id)     REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES action_proposals(tenant_id, id)
);
-- At most ONE live (unconsumed) confirmation per proposal.
CREATE UNIQUE INDEX IF NOT EXISTS action_confirmations_live_uniq
  ON action_confirmations (tenant_id, proposal_id) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS action_executions (
  tenant_id           TEXT NOT NULL,
  id                  UUID NOT NULL DEFAULT gen_random_uuid(),
  user_id             TEXT NOT NULL,
  google_account_id   UUID NOT NULL,
  proposal_id         UUID NOT NULL,
  action_type         TEXT NOT NULL,
  idempotency_key     TEXT NOT NULL,
  -- External-side-effect state machine. A Postgres transaction cannot commit
  -- atomically with Google, so uncertainty is explicit rather than hidden:
  -- RESERVED → EXTERNAL_STARTED → SUCCEEDED | FAILED_RETRYABLE | FAILED_FINAL
  --                             ↘ UNKNOWN_NEEDS_RECONCILE (outcome unknown)
  state               TEXT NOT NULL DEFAULT 'RESERVED',
  confirmation_id     UUID,
  result              JSONB,
  error_class         TEXT,                  -- classification only, never raw provider text
  google_resource_ref JSONB,
  reversal_of         UUID,                  -- this execution undid that one
  reversed_by         UUID,
  attempts            INTEGER NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  external_started_at TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id)           REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, proposal_id)       REFERENCES action_proposals(tenant_id, id),
  FOREIGN KEY (tenant_id, confirmation_id)   REFERENCES action_confirmations(tenant_id, id),
  CONSTRAINT action_executions_state_chk CHECK (state IN
    ('RESERVED','EXTERNAL_STARTED','SUCCEEDED','FAILED_RETRYABLE','FAILED_FINAL','UNKNOWN_NEEDS_RECONCILE'))
);
-- THE idempotency guarantee: one execution per (tenant, user, account, action, key).
-- All four scoping columns are NOT NULL so no NULL-distinctness hole exists.
CREATE UNIQUE INDEX IF NOT EXISTS action_executions_idempotency_uniq
  ON action_executions (tenant_id, user_id, google_account_id, action_type, idempotency_key);

-- ── RLS: enabled + forced, tenant-scoped, fail-closed without context ──────
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['action_proposals','action_confirmations','action_executions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON action_proposals, action_confirmations, action_executions TO xaviour_app;
-- Deliberately NO DELETE grant: action history is append/transition-only.
