-- 0027_vnext_tidy_waiting.sql — Brief phase 5: reply times, one-click unsubscribe offers, the header scan's place (2026-11-16).
-- NOT APPLIED ANYWHERE. Written as a file only. Applying it, locally or in production, needs the owner's explicit YES.
-- Why: "waiting" should say "silent longer than usual" (twice a person's usual reply time), and Tidy should stop a stream
-- with one tap where the sender offers a real RFC 8058 one-click unsubscribe. Both come from a one-time, paged,
-- headers-only scan of 12 months (no bodies, no model), run for the pilot owner only (XAVIOUR_VNEXT_BRIEF_TIDY=on).
-- Content: addresses and domains the event log already holds, numbers, Gmail message ids, closed outcome codes. No
-- subject, no body, no unsubscribe address (it carries a personal token): it is re-read from the message at tap time.
-- Three new tables. Nothing existing changes. An image that does not know them runs unchanged with them applied.
-- Idempotent: the runners re-apply every file each run.

SET lock_timeout = '10s';

-- How fast each person answers the owner: the most recent reply times in hours (at most 50 kept).
CREATE TABLE IF NOT EXISTS vnext_contact_reply_times (
  tenant_id   TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  address     TEXT NOT NULL CHECK (address ~ '^[^@\s]{1,64}@[a-z0-9.-]{1,190}$'),
  hours       REAL[] NOT NULL CHECK (cardinality(hours) <= 50),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, address),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

-- Senders that offer a strict one-click unsubscribe, and what happened when the owner pressed it.
CREATE TABLE IF NOT EXISTS vnext_unsubscribe_offers (
  tenant_id          TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  sender_domain      TEXT NOT NULL CHECK (sender_domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$' AND char_length(sender_domain) <= 120),
  latest_message_id  TEXT NOT NULL CHECK (latest_message_id ~ '^[A-Za-z0-9]{1,64}$'),
  latest_at          TIMESTAMPTZ NOT NULL,
  messages_12m       INTEGER NOT NULL CHECK (messages_12m >= 0),
  tapped_at          TIMESTAMPTZ,
  outcome            TEXT CHECK (outcome IS NULL OR outcome IN ('sent', 'refused_by_sender', 'no_longer_offered', 'unsafe_address', 'timeout', 'network_error')),
  http_status        INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
  PRIMARY KEY (tenant_id, user_id, sender_domain),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

-- Where the one-time scan is, per account: the page to read next, and when it finished.
CREATE TABLE IF NOT EXISTS vnext_header_scan (
  tenant_id          TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  page_token         TEXT CHECK (page_token IS NULL OR char_length(page_token) <= 400),
  threads_done       INTEGER NOT NULL DEFAULT 0 CHECK (threads_done >= 0),
  started_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at            TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, user_id, google_account_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['vnext_contact_reply_times', 'vnext_unsubscribe_offers', 'vnext_header_scan'] LOOP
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

-- Least privilege. Never DELETE.
REVOKE ALL ON vnext_contact_reply_times, vnext_unsubscribe_offers, vnext_header_scan FROM xaviour_app;
GRANT SELECT, INSERT ON vnext_contact_reply_times, vnext_unsubscribe_offers, vnext_header_scan TO xaviour_app;
GRANT UPDATE (hours, updated_at) ON vnext_contact_reply_times TO xaviour_app;
GRANT UPDATE (google_account_id, latest_message_id, latest_at, messages_12m, tapped_at, outcome, http_status) ON vnext_unsubscribe_offers TO xaviour_app;
GRANT UPDATE (page_token, threads_done, done_at) ON vnext_header_scan TO xaviour_app;
