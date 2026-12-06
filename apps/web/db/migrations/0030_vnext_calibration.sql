-- 0030 — Release 114: what a user confirms about their own mail (20 Nov 2026). Approved by the owner 20 Nov 2026.
--
-- Why: three optional choices sharpen the Brief (who should never wait, which senders to keep out, how much the bar at
-- the top says), and the 12-month header scan has to count every sender, not only those with a one-click unsubscribe.
--
-- Content:
--   1. vnext_vip_people    the addresses the user confirmed as "never wait" (or declined, kept as a revoked row so the
--                          same person is not offered again). An address and dates: no message text.
--   2. vnext_sender_volume per sender domain, from message HEADERS of the last 12 months: how many emails arrived and
--                          how many of those conversations the user answered. Counts and a date: no message text.
--   3. vnext_header_scan.scan_version  which kind of scan a row is: 1 = the scan as it was (release 101), 2 = a scan
--                          that also fills vnext_sender_volume, 3 = one more pass that fills ONLY vnext_sender_volume
--                          for an account whose first scan had already finished (so nothing is counted twice).
--   4. vnext_memory_rules.source also accepts 'owner_calibration' (chosen on the calibration card) and
--                          'owner_action_learned' (offered after repeated card actions, and accepted or declined).
--   5. vnext_state_purge_account also clears the two new tables when the user's last account is un-enrolled, and with
--      them everything else the header scan made (reply times, unsubscribe offers, the scan's own position: an older
--      gap, 0027 never added them), so an account that enrols again is scanned afresh instead of staying empty.
--      (erase-user.mjs finds every table with a tenant_id by itself.)
--
-- Nothing existing changes for code that does not know about this (release 113 inserts scan rows without a version:
-- they get 1, the old behaviour). Idempotent. Rollback of the DATABASE: none needed (additive). Rollback of the APP to
-- release 113 while an extra pass (scan_version 3) is unfinished: 113 would continue that row as a full scan and count
-- reply times and unsubscribe offers twice. Before such a rollback, check that no row has scan_version = 3 AND done_at
-- IS NULL (or set those rows' done_at); the pass takes a few background runs per account.

SET lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS vnext_vip_people (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  address     TEXT NOT NULL CHECK (address = lower(address) AND address ~ '^[^@\s<>]+@[a-z0-9-]+(\.[a-z0-9-]+)+$' AND char_length(address) <= 254),
  source      TEXT NOT NULL CHECK (source IN ('owner_calibration', 'owner_action_learned', 'owner_settings')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);
-- One live row per person.
CREATE UNIQUE INDEX IF NOT EXISTS vnext_vip_people_live_uniq ON vnext_vip_people (tenant_id, user_id, address) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS vnext_vip_people_user ON vnext_vip_people (tenant_id, user_id);

CREATE TABLE IF NOT EXISTS vnext_sender_volume (
  tenant_id      TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  sender_domain  TEXT NOT NULL CHECK (sender_domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$' AND char_length(sender_domain) <= 120),
  messages_12m   INTEGER NOT NULL DEFAULT 0 CHECK (messages_12m >= 0),
  owner_replies  INTEGER NOT NULL DEFAULT 0 CHECK (owner_replies >= 0),
  latest_at      TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, sender_domain),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

ALTER TABLE vnext_header_scan ADD COLUMN IF NOT EXISTS scan_version INTEGER NOT NULL DEFAULT 1 CHECK (scan_version IN (1, 2, 3));

ALTER TABLE vnext_memory_rules DROP CONSTRAINT IF EXISTS vnext_memory_rules_source_check;
ALTER TABLE vnext_memory_rules ADD CONSTRAINT vnext_memory_rules_source_check
  CHECK (source IN ('owner_said_not_relevant', 'owner_told_assistant', 'owner_calibration', 'owner_action_learned'));

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['vnext_vip_people', 'vnext_sender_volume'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS vnext_own ON %I', t);
    EXECUTE format(
      'CREATE POLICY vnext_own ON %I USING (tenant_id = current_setting(''app.tenant_id'', true) AND user_id = current_setting(''app.user_id'', true)) '
      'WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true) AND user_id = current_setting(''app.user_id'', true))', t);
    EXECUTE format('DROP POLICY IF EXISTS vnext_owner_fn ON %I', t);
    EXECUTE format('CREATE POLICY vnext_owner_fn ON %I FOR ALL TO %I USING (true) WITH CHECK (true)', t, current_user);
  END LOOP;
END $$;

-- Least privilege. Never DELETE from the application; a person is taken off the list by marking the row revoked.
REVOKE ALL ON vnext_vip_people, vnext_sender_volume FROM xaviour_app;
GRANT SELECT, INSERT ON vnext_vip_people, vnext_sender_volume TO xaviour_app;
GRANT UPDATE (revoked_at) ON vnext_vip_people TO xaviour_app;
GRANT UPDATE (messages_12m, owner_replies, latest_at, updated_at) ON vnext_sender_volume TO xaviour_app;
GRANT UPDATE (scan_version, threads_done) ON vnext_header_scan TO xaviour_app;

-- Un-enrollment: 0022's purge, plus the two new tables once the user has no enrolled account left. Same body otherwise;
-- this file runs after 0022 on every apply, so this definition is the one in force.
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
    DELETE FROM public.vnext_vip_people WHERE tenant_id = tenant AND user_id = usr;
    DELETE FROM public.vnext_sender_volume WHERE tenant_id = tenant AND user_id = usr;
    DELETE FROM public.vnext_contact_reply_times WHERE tenant_id = tenant AND user_id = usr;
    DELETE FROM public.vnext_unsubscribe_offers WHERE tenant_id = tenant AND user_id = usr;
    DELETE FROM public.vnext_header_scan WHERE tenant_id = tenant AND user_id = usr;
  END IF;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION vnext_state_purge_account(UUID) FROM PUBLIC, xaviour_app;
GRANT EXECUTE ON FUNCTION vnext_state_purge_account(UUID) TO xaviour_app;
