-- 0018 — Tidy / Auto Handle autonomy (2026-10-06). Additive and idempotent.
--   tidy_jobs.origin       manual | continuous | legacy   (who started the job; legacy = before this migration)
--   tidy_jobs.outcome      completed | completed_with_issues | failed | unknown   (set when a job finishes)
--   action_executions.verification / verified_at   post-write provider verification (verified | unverified | ambiguous)
--   sync_state.auto_handle_lease_until             fenced lease for the server-side Auto Handle trigger
--   tidy_auto_accounts()   SECURITY DEFINER enumeration of enrolled accounts (routing ids only), same pattern as
--                          tidy_resumable_jobs(): RLS is fail-closed without a tenant context, so the scheduler
--                          discovers owners through this helper and does every read/write under their own tenant.
-- Numbering: 0011/0012 live on the Tidy branch, 0013–0015 are in production, 0016/0017 belong to vNext → 0018.

ALTER TABLE tidy_jobs ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE tidy_jobs ADD COLUMN IF NOT EXISTS outcome TEXT;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tidy_jobs_origin_chk') THEN
    ALTER TABLE tidy_jobs ADD CONSTRAINT tidy_jobs_origin_chk CHECK (origin IN ('manual','continuous','legacy'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tidy_jobs_outcome_chk') THEN
    ALTER TABLE tidy_jobs ADD CONSTRAINT tidy_jobs_outcome_chk CHECK (outcome IS NULL OR outcome IN ('completed','completed_with_issues','failed','unknown'));
  END IF;
END $$;

ALTER TABLE action_executions ADD COLUMN IF NOT EXISTS verification TEXT;
ALTER TABLE action_executions ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'action_executions_verification_chk') THEN
    ALTER TABLE action_executions ADD CONSTRAINT action_executions_verification_chk
      CHECK (verification IS NULL OR verification IN ('verified','unverified','ambiguous'));
  END IF;
END $$;

ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS auto_handle_lease_until TIMESTAMPTZ;

-- Conservative backfill from recorded facts only (never guessed). Re-running changes nothing: it fills NULLs.
-- An execution settled by a label re-read (reconcile) IS verified; every other historical success is unverified.
UPDATE action_executions SET verification = 'verified', verified_at = completed_at
 WHERE verification IS NULL AND state = 'SUCCEEDED' AND error_class IN ('reconciled_applied','reconciled_partial');
UPDATE action_executions SET verification = 'unverified'
 WHERE verification IS NULL AND state = 'SUCCEEDED' AND action_type IN ('ARCHIVE_MESSAGE','UNARCHIVE_MESSAGE');

UPDATE tidy_jobs j SET outcome = CASE
    WHEN EXISTS (SELECT 1 FROM tidy_job_items i JOIN action_executions e ON e.tenant_id = i.tenant_id AND e.id = i.execution_id
                 WHERE i.tenant_id = j.tenant_id AND i.job_id = j.id AND e.state IN ('UNKNOWN_NEEDS_RECONCILE','EXTERNAL_STARTED')) THEN 'unknown'
    WHEN j.moved = 0 AND j.failed > 0 THEN 'failed'
    WHEN j.failed > 0 THEN 'completed_with_issues'
    ELSE 'completed' END
 WHERE j.outcome IS NULL AND j.status IN ('complete','undone','cancelled');

CREATE INDEX IF NOT EXISTS action_executions_verification_idx
  ON action_executions (tenant_id, google_account_id, state, verification, created_at DESC);

-- Enumeration helper for the Auto Handle scheduler: routing ids only, enrolled + usable accounts only.
DO $$
BEGIN
  EXECUTE format('DROP POLICY IF EXISTS auto_handle_enumerate ON sync_state');
  EXECUTE format('CREATE POLICY auto_handle_enumerate ON sync_state FOR SELECT TO %I USING (true)', current_user);
  EXECUTE format('DROP POLICY IF EXISTS auto_handle_enumerate ON google_accounts');
  EXECUTE format('CREATE POLICY auto_handle_enumerate ON google_accounts FOR SELECT TO %I USING (true)', current_user);
END $$;

CREATE OR REPLACE FUNCTION tidy_auto_accounts()
RETURNS TABLE (tenant_id TEXT, user_id TEXT, google_account_id UUID)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT s.tenant_id, a.user_id, s.google_account_id
  FROM public.sync_state s
  JOIN public.google_accounts a ON a.tenant_id = s.tenant_id AND a.id = s.google_account_id
  WHERE (s.meta->>'continuousTidy') = 'true'
    AND a.revoked_at IS NULL AND a.reconnect_required_at IS NULL AND a.encrypted_refresh_token IS NOT NULL
$$;
REVOKE ALL ON FUNCTION tidy_auto_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tidy_auto_accounts() TO xaviour_app;
