-- 0022_vnext_sent_lookups.sql — vNext: the cached answer of the read-only Sent lookup (recovery 2026-11-05). LOCAL ONLY:
-- written, not applied anywhere but the local database. Applying it to production needs the owner's explicit YES.
-- RELEASE ORDER (pre-release S3, confirmed by the rollback rehearsal): apply this BEFORE the app image that reads it.
-- That image without this table does NOT behave as before: no lookup can be stored, so every sender outside the synced
-- window reads as a first contact with no draft. The previous image (rev 79) runs unchanged with the table present, so
-- an app rollback never needs this undone. After it, never re-run the migrate task with an image older than this file:
-- its runner would restore 0017's purge function, which does not clear this table.
--
-- Why: production syncs 14 days, so a customer the user has not emailed recently looked like a first contact. For an
-- ambiguous sender only, an ingest run asks Gmail once "is there mail in Sent to this address?" (messages.list, ids only,
-- one read-only GET under the existing Gmail grant) and stores the yes/no here, per (tenant, user, address). "wrote"
-- never expires; "never" is re-asked after 7 days (app rule). A failed lookup stores nothing (the card says Xaviour could not check).
-- Content: an address the user received mail from, a boolean and a time. No subject, id, body or count.
-- Tenancy as in 0017: tenant_id AND user_id on every row, RLS ENABLED and FORCED on both, the runtime role xaviour_app
-- may SELECT, INSERT and UPDATE (wrote, checked_at), never DELETE. Rows go with the user's last account (purge below).
-- Idempotent (IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS): the runners re-apply every file each run.

SET lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS vnext_sent_lookups (
  tenant_id   TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  address     TEXT NOT NULL CHECK (address = lower(address) AND address ~ '^[^\s@]{1,64}@[^\s@]{1,255}$'),
  wrote       BOOLEAN NOT NULL,
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, address),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

ALTER TABLE vnext_sent_lookups ENABLE ROW LEVEL SECURITY;
ALTER TABLE vnext_sent_lookups FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS vnext_own ON vnext_sent_lookups;
CREATE POLICY vnext_own ON vnext_sent_lookups
  USING (tenant_id = current_setting('app.tenant_id', true) AND user_id = current_setting('app.user_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) AND user_id = current_setting('app.user_id', true));
-- The owner's policy exists for the SECURITY DEFINER purge only (FORCE binds the owner too), as in 0017.
DO $$ BEGIN
  EXECUTE 'DROP POLICY IF EXISTS vnext_owner_fn ON vnext_sent_lookups';
  EXECUTE format('CREATE POLICY vnext_owner_fn ON vnext_sent_lookups FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

REVOKE ALL ON vnext_sent_lookups FROM xaviour_app;
GRANT SELECT, INSERT ON vnext_sent_lookups TO xaviour_app;
GRANT UPDATE (wrote, checked_at) ON vnext_sent_lookups TO xaviour_app;

-- Un-enrollment: 0017's purge, plus this table once the user has no enrolled account left. Same body as 0017 otherwise;
-- this file runs after 0017 on every apply, so this definition is the one in force.
CREATE OR REPLACE FUNCTION vnext_state_purge_account(p_account UUID)
RETURNS BIGINT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  tenant TEXT := current_setting('app.tenant_id', true);
  usr TEXT := current_setting('app.user_id', true);
  n BIGINT;
BEGIN
  IF tenant IS NULL OR tenant = '' OR usr IS NULL OR usr = '' THEN RAISE EXCEPTION 'vnext_state_purge_account: no tenant/user context'; END IF;
  DELETE FROM public.vnext_send_decisions WHERE tenant_id = tenant AND user_id = usr AND google_account_id = p_account;
  DELETE FROM public.vnext_event_log WHERE tenant_id = tenant AND user_id = usr AND google_account_id = p_account;  -- cascades readings, evidence, actions, live
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM public.vnext_sources WHERE tenant_id = tenant AND user_id = usr AND google_account_id = p_account;
  UPDATE public.vnext_enrollment SET unenrolled_at = coalesce(unenrolled_at, now()) WHERE tenant_id = tenant AND user_id = usr AND google_account_id = p_account;
  IF NOT EXISTS (SELECT 1 FROM public.vnext_enrollment WHERE tenant_id = tenant AND user_id = usr AND unenrolled_at IS NULL) THEN
    DELETE FROM public.vnext_situation_index WHERE tenant_id = tenant AND user_id = usr;
    DELETE FROM public.vnext_self_identities WHERE tenant_id = tenant AND user_id = usr;
    DELETE FROM public.vnext_model_spend WHERE tenant_id = tenant AND user_id = usr;
    DELETE FROM public.vnext_sent_lookups WHERE tenant_id = tenant AND user_id = usr;
  END IF;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION vnext_state_purge_account(UUID) FROM PUBLIC, xaviour_app;
GRANT EXECUTE ON FUNCTION vnext_state_purge_account(UUID) TO xaviour_app;

RESET lock_timeout;
