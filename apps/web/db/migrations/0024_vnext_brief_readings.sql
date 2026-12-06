-- 0024_vnext_brief_readings.sql — Brief shadow: the Brief's reading of a message body, as closed codes (2026-11-16).
-- NOT APPLIED ANYWHERE. Written as a file only. Applying it, locally or in production, needs the owner's explicit YES.
-- Why: phase 1 of the Brief wiring measures the new reading (Claude Sonnet 5.5, vnext/.local study of Nov 2026) on the
-- pilot owner's live mail before anything is shown. Each reading is stored beside the evidence it was read with.
-- Content rule (unchanged): closed codes, ISO dates and booleans only. There is no text column and no JSON column, so
-- nothing from a message or from the model's wording can be stored here. Amounts and codes are never kept.
-- One new table. No existing table, column, constraint, function or grant changes. An image that does not know the
-- table runs unchanged with it applied, and the writer is off unless XAVIOUR_VNEXT_BRIEF_SHADOW=on for the one
-- XAVIOUR_VNEXT_RECONCILE_USER pair, so an app rollback never needs this undone.
-- RELEASE ORDER: apply BEFORE setting XAVIOUR_VNEXT_BRIEF_SHADOW=on.
-- Retention: rows go with their event (ON DELETE CASCADE), so the existing retention sweep covers them.
-- Idempotent: the runners re-apply every file each run.

SET lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS vnext_brief_readings (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  event_id           UUID NOT NULL,
  prompt_version     TEXT NOT NULL CHECK (prompt_version ~ '^[a-z0-9-]{1,40}$'),
  tier               TEXT NOT NULL CHECK (tier IN ('needs_owner', 'check', 'worth_knowing', 'timely_only', 'own_note', 'noise')),
  confidence         TEXT NOT NULL CHECK (confidence IN ('clear', 'likely', 'guess')),
  kind_of_thing      TEXT NOT NULL CHECK (kind_of_thing IN ('payment_or_invoice', 'subscription_or_renewal', 'booking_or_travel', 'delivery', 'appointment_or_event',
                                                           'identity_or_verification', 'security_alert', 'statement_or_document', 'circular_or_notice', 'invitation',
                                                           'message_from_a_person', 'marketing', 'other')),
  consequence        TEXT NOT NULL CHECK (consequence IN ('financial_or_legal', 'service_or_access_loss', 'a_person_is_waiting', 'missed_opportunity_only', 'none')),
  action             TEXT NOT NULL CHECK (action IN ('pay', 'respond_or_act', 'verify_or_decide', 'none')),
  deadline           DATE,
  closure_condition  TEXT NOT NULL CHECK (closure_condition IN ('payment_confirmed_by_sender', 'owner_replies', 'sender_confirms_completion', 'document_or_form_submitted', 'event_or_date_passes', 'none')),
  settles_earlier    TEXT NOT NULL CHECK (settles_earlier IN ('yes', 'no', 'unclear')),
  timely_kind        TEXT NOT NULL CHECK (timely_kind IN ('sign_in_code', 'parcel', 'travel', 'reservation', 'appointment', 'event', 'none')),
  timely_moment      TEXT CHECK (timely_moment IS NULL OR timely_moment ~ '^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$'),
  has_reference      BOOLEAN NOT NULL,
  stakes             TEXT NOT NULL CHECK (stakes IN ('high', 'ordinary')),
  read_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id, event_id) REFERENCES vnext_event_log(tenant_id, user_id, id) ON DELETE CASCADE
);
-- One reading per event and prompt version: a newer read replaces it in place (the runtime role has no DELETE).
CREATE UNIQUE INDEX IF NOT EXISTS vnext_brief_readings_event_version_uniq ON vnext_brief_readings (tenant_id, event_id, prompt_version);
CREATE INDEX IF NOT EXISTS vnext_brief_readings_user_read_idx ON vnext_brief_readings (tenant_id, user_id, read_at);

-- Row security: FORCED, on tenant AND user, the same as every vnext table (0017).
ALTER TABLE vnext_brief_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE vnext_brief_readings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS vnext_own ON vnext_brief_readings;
CREATE POLICY vnext_own ON vnext_brief_readings
  USING (tenant_id = current_setting('app.tenant_id', true) AND user_id = current_setting('app.user_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) AND user_id = current_setting('app.user_id', true));
DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS vnext_owner_fn ON vnext_brief_readings';
  EXECUTE format('CREATE POLICY vnext_owner_fn ON vnext_brief_readings FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- Least privilege for the runtime role: read, insert, and update of the code columns only. Never DELETE.
REVOKE ALL ON vnext_brief_readings FROM xaviour_app;
GRANT SELECT, INSERT ON vnext_brief_readings TO xaviour_app;
GRANT UPDATE (tier, confidence, kind_of_thing, consequence, action, deadline, closure_condition, settles_earlier, timely_kind, timely_moment, has_reference, stakes, read_at) ON vnext_brief_readings TO xaviour_app;
