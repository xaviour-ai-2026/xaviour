-- Tidy V2 (2026-09-05): ONE user decision → a persistent background clean-up
-- job that the in-process pump advances batch by batch. Replaces the
-- container-local prepared-batches.json entirely: every id the user approved,
-- every batch outcome and every execution id needed for Undo lives here.
--
-- Same isolation contract as Phase 2/3: RLS ENABLED + FORCED, composite FKs
-- so a job can never straddle two tenants, runtime role xaviour_app
-- (NOBYPASSRLS) only. Content policy: message ids and short outcome reasons
-- only — never subjects, senders or bodies.

CREATE TABLE IF NOT EXISTS tidy_jobs (
  tenant_id          TEXT NOT NULL,
  id                 UUID NOT NULL DEFAULT gen_random_uuid(),
  user_id            TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  lane               TEXT NOT NULL DEFAULT 'safe_noise',
  -- running → complete | cancelled ; complete → undoing → undone
  status             TEXT NOT NULL DEFAULT 'running',
  approved_count     INTEGER NOT NULL,                 -- what the user said yes to
  moved              INTEGER NOT NULL DEFAULT 0,
  skipped            INTEGER NOT NULL DEFAULT 0,       -- gate no longer confident / already gone
  failed             INTEGER NOT NULL DEFAULT 0,       -- Gmail refused after retries
  restored           INTEGER NOT NULL DEFAULT 0,       -- Undo progress
  last_error_class   TEXT,                             -- classification only, never provider text
  lease_until        TIMESTAMPTZ,                      -- pump ownership; expired lease = resumable
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at       TIMESTAMPTZ,
  undone_at          TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id)           REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);
-- ONE active job per Google account (running or undoing).
CREATE UNIQUE INDEX IF NOT EXISTS tidy_jobs_active_uniq
  ON tidy_jobs (tenant_id, google_account_id) WHERE status IN ('running', 'undoing');
CREATE INDEX IF NOT EXISTS tidy_jobs_user_idx ON tidy_jobs (tenant_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tidy_job_items (
  tenant_id     TEXT NOT NULL,
  job_id        UUID NOT NULL,
  message_id    TEXT NOT NULL,                        -- Gmail message id (opaque)
  seq           INTEGER NOT NULL,                     -- approval order; the pump walks it ascending
  -- pending → moved | skipped | failed ; moved → restored
  state         TEXT NOT NULL DEFAULT 'pending',
  reason        TEXT,                                 -- short deterministic reason, no content
  audit_id      TEXT,                                 -- Tidy history row for this item's batch
  execution_id  UUID,                                 -- action_executions row Undo reverses
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, job_id, message_id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES tidy_jobs(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS tidy_job_items_pending_idx ON tidy_job_items (tenant_id, job_id, state, seq);

-- ── RLS: enabled + forced, tenant-scoped, fail-closed without context ──────
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['tidy_jobs','tidy_job_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON tidy_jobs, tidy_job_items TO xaviour_app;
-- Deliberately NO DELETE grant: job history is append/transition-only.

-- ── Boot-time resume: a narrowly scoped SECURITY DEFINER helper ────────────
-- After an ECS restart the pump must find every job still running/undoing
-- across tenants, but xaviour_app has no tenant context yet and RLS is
-- fail-closed. Instead of a registry table outside RLS, this function (owned
-- by the migration owner, executable ONLY by xaviour_app) returns the minimum
-- routing ids and nothing else: no counts, no message ids, no content, no
-- token data. The pump then SET LOCALs the proper tenant context before it
-- reads or updates tidy_jobs / tidy_job_items. xaviour_app keeps NOBYPASSRLS.
--
-- FORCE ROW LEVEL SECURITY binds the table owner too, so the definer needs
-- its own read policy: permissive, SELECT-only, restricted TO the migration
-- owner role (the role running this file) — never to xaviour_app.
DO $$
BEGIN
  EXECUTE format('DROP POLICY IF EXISTS pump_resume_owner ON tidy_jobs');
  EXECUTE format('CREATE POLICY pump_resume_owner ON tidy_jobs FOR SELECT TO %I USING (true)', current_user);
END $$;

CREATE OR REPLACE FUNCTION tidy_resumable_jobs()
RETURNS TABLE (tenant_id TEXT, user_id TEXT, google_account_id UUID, job_id UUID)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT j.tenant_id, j.user_id, j.google_account_id, j.id
  FROM public.tidy_jobs j
  WHERE j.status IN ('running', 'undoing')
$$;

REVOKE ALL ON FUNCTION tidy_resumable_jobs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tidy_resumable_jobs() TO xaviour_app;
