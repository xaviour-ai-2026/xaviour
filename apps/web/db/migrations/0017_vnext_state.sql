-- 0017_vnext_state.sql — vNext durable state. Approved for LOCAL apply 2026-10-06; ships in the image like every migration.
--
-- A clean new schema, not 0016 (the local Phase 3A shadow, a research store) promoted. What changes and why:
--   1. Header verdicts survive replay: vnext_readings.verdict is explicit. An empty reading is never read as "low value".
--   2. Confirmed self identities survive restart: vnext_self_identities (was a file in vnext/.local).
--   3. Event ids never collide: events are keyed by a UUID; replay order is a global sequence (vnext_seq). In-memory
--      ids (evt-N, party-N, it-N, sit-N) are reassigned on every load and never stored, so two accounts in one tenant,
--      or retention deleting old events, cannot shift what a stored row points to. People are stored by address.
--   4. Retention cannot break reconstruction: events of an open Situation are kept up to a hard hold; only events of
--      closed Situations older than the window are deleted (vnext_state_retention_sweep), and replay no longer needs
--      contiguous ids.
--   5. Decisions and corrections are durable: vnext_user_actions is an append-only journal, re-applied on replay at
--      the point in history the user acted (based_on_seq). Sends have a write-ahead record (vnext_send_decisions)
--      holding the action engine's proposal ids, so a restart can never start a second send.
-- Situations and their evidence links stay DERIVED (deterministic replay of events + journal), as in the slice.
-- vnext_situation_index + vnext_event_log.situation_key are a durable index of that derivation: what retention reads.
--
-- Tenancy: every table carries tenant_id AND user_id; RLS is ENABLED and FORCED with one policy on BOTH
-- app.tenant_id and app.user_id (stricter than 0016, which was tenant-only). Account-keyed rows must name an account
-- the same user owns (trigger). The runtime role xaviour_app gets SELECT/INSERT/UPDATE, never DELETE: rows leave only
-- through the SECURITY DEFINER retention and purge functions, which take tenant and user from the session context.
-- Content: no body, excerpt, prompt or model-output column anywhere. Labels are capped at 160 characters; evidence
-- values are closed codes or ISO days. Recipient addresses are stored (correlation needs them), tenant+user scoped.
-- Idempotent (IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS): the runners re-apply every file each run.

-- The first apply adds foreign keys to users and google_accounts: never wait long behind live traffic for their locks.
SET lock_timeout = '10s';

-- One sequence orders events and user actions together: replay interleaves them exactly as they happened.
CREATE SEQUENCE IF NOT EXISTS vnext_seq;

-- ── enrollment: the explicit allow-list of accounts vNext ingests (empty: vNext does nothing) ─────────────────
CREATE TABLE IF NOT EXISTS vnext_enrollment (
  tenant_id          TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  enrolled_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  unenrolled_at      TIMESTAMPTZ,
  retention_days     INTEGER NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 30),
  open_hold_days     INTEGER NOT NULL DEFAULT 90 CHECK (open_hold_days BETWEEN 30 AND 90),
  PRIMARY KEY (tenant_id, google_account_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

-- ── source cursor, freshness lease and ingest lease, per account and source ─────────────────────────────────
CREATE TABLE IF NOT EXISTS vnext_sources (
  tenant_id          TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  source             TEXT NOT NULL CHECK (source IN ('gmail', 'google_calendar')),
  history_id         TEXT CHECK (history_id ~ '^[0-9]{1,30}$'),
  page_token         TEXT CHECK (char_length(page_token) <= 512),
  backfill_complete  BOOLEAN NOT NULL DEFAULT false,
  verified_at        TIMESTAMPTZ,                -- last successful read: the freshness lease starts here
  verified_until     TIMESTAMPTZ,                -- the lease; never extended without a successful read
  last_error         TEXT CHECK (last_error ~ '^[a-z_]{1,40}$'),   -- failure family code only, never a payload
  reauth_required    BOOLEAN NOT NULL DEFAULT false,
  lease_owner        TEXT CHECK (lease_owner ~ '^[A-Za-z0-9._:-]{1,80}$'),  -- the worker task holding this account
  lease_until        TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, google_account_id, source),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

-- ── normalized events: ids, headers, participants, flags. No body column. ──────────────────────────────────
CREATE TABLE IF NOT EXISTS vnext_event_log (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                BIGINT NOT NULL DEFAULT nextval('vnext_seq') UNIQUE,
  tenant_id          TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  source             TEXT NOT NULL CHECK (source IN ('gmail', 'google_calendar')),
  type               TEXT NOT NULL CHECK (type IN ('message.received', 'message.sent', 'calendar.created')),
  dedupe_key         TEXT NOT NULL CHECK (char_length(dedupe_key) <= 300),
  object_id          TEXT NOT NULL CHECK (char_length(object_id) <= 200),
  container_id       TEXT NOT NULL CHECK (char_length(container_id) <= 200),
  revision           TEXT NOT NULL CHECK (char_length(revision) <= 100),
  occurred_at        TIMESTAMPTZ NOT NULL,
  observed_at        TIMESTAMPTZ NOT NULL,
  author             TEXT NOT NULL CHECK (char_length(author) <= 320),
  participants       TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(participants) <= 100),
  title              TEXT NOT NULL DEFAULT '' CHECK (char_length(title) <= 1000),   -- subject line only
  reply_to           TEXT CHECK (char_length(reply_to) <= 320),
  tokens             TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(tokens) <= 50),
  attachment_names   TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(attachment_names) <= 50),
  starts_at          TIMESTAMPTZ,                -- calendar events only
  category           TEXT NOT NULL CHECK (category ~ '^[a-z_]{1,40}$'),            -- deterministic pre-filter class
  situation_key      UUID,                       -- index: the anchor event of the Situation this event belongs to
  processed_at       TIMESTAMPTZ,
  deleted_at         TIMESTAMPTZ,                -- provider deletion: kept as a tombstone, derived rows go
  UNIQUE (tenant_id, google_account_id, dedupe_key),
  UNIQUE (tenant_id, user_id, id),               -- children reference an event of the SAME tenant and user only
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS vnext_event_log_user_seq_idx ON vnext_event_log (tenant_id, user_id, seq);
CREATE INDEX IF NOT EXISTS vnext_event_log_situation_idx ON vnext_event_log (tenant_id, user_id, situation_key);

-- ── readings: one per event, replaced whole. The header verdict is explicit (fix 1). ────────────────────────
-- Derived items only: kinds from a closed list, labels capped, no body-like key. People are stored by address and
-- events by UUID; in-memory ids are never stored.
CREATE OR REPLACE FUNCTION vnext_items_ok(items JSONB) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_typeof(items) = 'array' AND coalesce(bool_and(
    jsonb_typeof(i) = 'object'
    AND i->>'kind' IN ('fact', 'ask', 'commitment', 'answer', 'deadline', 'risk_tag', 'possible_ask', 'notice')
    AND coalesce(char_length(i->>'text'), 0) <= 160 AND coalesce(char_length(i->>'what'), 0) <= 160
    AND coalesce(char_length(i->>'label'), 0) <= 160
    AND NOT (i ?| ARRAY['body', 'excerpt', 'prompt', 'raw', 'snippet', 'html'])
  ), true) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(items) = 'array' THEN items ELSE '[]'::jsonb END) AS i
$$;

CREATE TABLE IF NOT EXISTS vnext_readings (
  tenant_id   TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  event_id    UUID NOT NULL,
  revision    TEXT NOT NULL CHECK (char_length(revision) <= 100),
  outcome     TEXT NOT NULL CHECK (outcome IN ('ok', 'cannot_decide')),
  verdict     TEXT CHECK (verdict IN ('consequential', 'low_value')),   -- only a judged uncertain machine subject has one
  reader      TEXT NOT NULL CHECK (reader ~ '^[a-z_.]{1,40}@[0-9]{1,4}$'),
  items       JSONB NOT NULL DEFAULT '[]' CHECK (vnext_items_ok(items) AND octet_length(items::text) <= 16384),
  read_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, event_id),
  FOREIGN KEY (tenant_id, user_id, event_id) REFERENCES vnext_event_log(tenant_id, user_id, id) ON DELETE CASCADE
);

-- ── body evidence: closed claims about one event (Phase 3A-C). Never an ask, a commitment or a decision. ─────
CREATE TABLE IF NOT EXISTS vnext_evidence (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  event_id      UUID NOT NULL,
  predicate     TEXT NOT NULL CHECK (predicate IN ('read', 'deadline', 'next_move', 'payment_status', 'action_required', 'initiated_by_user', 'authored_by_reader')),
  value         TEXT NOT NULL CHECK (value ~ '^[a-z_]{1,20}$' OR value ~ '^\d{4}-\d{2}-\d{2}$'),
  claim_status  TEXT NOT NULL CHECK (claim_status IN ('CANDIDATE', 'CONFIRMED')),
  data          JSONB NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 4096
                                      AND NOT (data ?| ARRAY['body', 'excerpt', 'prompt', 'raw', 'snippet', 'refs'])),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id, event_id) REFERENCES vnext_event_log(tenant_id, user_id, id) ON DELETE CASCADE
);
-- One claim per event and predicate: a newer read of the same body replaces it in place (the runtime role has no DELETE).
CREATE UNIQUE INDEX IF NOT EXISTS vnext_evidence_event_predicate_uniq ON vnext_evidence (tenant_id, event_id, predicate);

-- ── the user's own addresses: each connected account, and those the user confirmed (fix 2) ──────────────────
CREATE TABLE IF NOT EXISTS vnext_self_identities (
  tenant_id     TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  address       TEXT NOT NULL CHECK (address = lower(address) AND address ~ '^[^\s@]{1,64}@[^\s@]{1,255}$'),
  source        TEXT NOT NULL CHECK (source IN ('account', 'user_confirmed')),
  confirmed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at    TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, user_id, address),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

-- ── the user's decisions and corrections: append-only, re-applied on replay (fix 5) ────────────────────────
-- Card-level actions only (what the card offered), never item ids or party ids: replay expands them again.
CREATE TABLE IF NOT EXISTS vnext_user_actions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq            BIGINT NOT NULL DEFAULT nextval('vnext_seq') UNIQUE,
  tenant_id      TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  situation_key  UUID NOT NULL,
  based_on_seq   BIGINT NOT NULL,     -- the newest event the user's canvas included: replay applies it right there
  kind           TEXT NOT NULL CHECK (kind IN ('decision', 'correction')),
  action         TEXT NOT NULL CHECK (action IN ('acknowledge', 'defer', 'confirm_settled', 'still_open', 'mark_read',
                                                 'this_is_mine', 'not_mine', 'someone_else_owns', 'already_handled', 'not_important', 'xaviour_got_this_wrong')),
  params         JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(params) = 'object' AND octet_length(params::text) <= 200),
  card_version   BIGINT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id, situation_key) REFERENCES vnext_event_log(tenant_id, user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS vnext_user_actions_user_idx ON vnext_user_actions (tenant_id, user_id, based_on_seq, seq);

-- ── sends: a write-ahead record before the action engine is called (fix 5, exactly-once across restarts) ────
CREATE TABLE IF NOT EXISTS vnext_send_decisions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  situation_key      UUID NOT NULL,
  anchor_event_id    UUID NOT NULL,              -- the message replied to
  content_hash       TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),   -- what the user approved; never the text
  context_version    BIGINT NOT NULL,
  draft_proposal_id  UUID,                       -- action engine proposal ids: retries resume these, never new ones
  send_proposal_id   UUID,
  sent_message_id    TEXT CHECK (char_length(sent_message_id) <= 200),   -- the provider's id of the sent reply: matches its echo
  status             TEXT NOT NULL CHECK (status IN ('authorized', 'draft_created', 'sending', 'executed', 'unknown', 'failed')),
  reason             TEXT CHECK (reason ~ '^[A-Z_]{1,40}$'),
  claim_owner        TEXT CHECK (claim_owner ~ '^[A-Za-z0-9._:-]{1,80}$'),  -- the one process driving this send now
  claim_until        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id, situation_key) REFERENCES vnext_event_log(tenant_id, user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id, anchor_event_id) REFERENCES vnext_event_log(tenant_id, user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);
-- One UNFINISHED send per reply to one message with one text: a second approval resumes it. A finished send (executed or
-- failed) never stands in for a new one, and the same text to another message is another send.
CREATE UNIQUE INDEX IF NOT EXISTS vnext_send_decisions_open ON vnext_send_decisions (tenant_id, user_id, anchor_event_id, content_hash)
  WHERE status IN ('authorized', 'draft_created', 'sending', 'unknown');

-- ── Live Now: the user's "Understood" survives restart; liveness itself is recomputed from leases ───────────
CREATE TABLE IF NOT EXISTS vnext_live_resolutions (
  tenant_id      TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  situation_key  UUID NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('deadline_soon', 'send_in_flight')),
  expires_key    TEXT NOT NULL CHECK (expires_key = '-' OR expires_key ~ '^\d{4}-\d{2}-\d{2}T'),
  resolved_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, situation_key, kind, expires_key),
  FOREIGN KEY (tenant_id, user_id, situation_key) REFERENCES vnext_event_log(tenant_id, user_id, id) ON DELETE CASCADE
);

-- ── durable index of the derivation: which Situations are open (what retention protects) ───────────────────
CREATE TABLE IF NOT EXISTS vnext_situation_index (
  tenant_id        TEXT NOT NULL,
  user_id          TEXT NOT NULL,
  situation_key    UUID NOT NULL,                -- anchor event id (stable across replays)
  open             BOOLEAN NOT NULL,             -- attention not quiet, or state not resolved
  attention_level  TEXT NOT NULL CHECK (attention_level IN ('needs_you', 'must_know', 'not_fully_understood', 'watching', 'quiet')),
  first_event_at   TIMESTAMPTZ NOT NULL,
  last_event_at    TIMESTAMPTZ NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, situation_key),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

-- ── model usage: content-free, for the per-user daily budget ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS vnext_model_spend (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  model_class    TEXT NOT NULL CHECK (model_class IN ('none', 'small', 'strong')),
  model_id       TEXT NOT NULL CHECK (char_length(model_id) <= 120),
  purpose        TEXT NOT NULL CHECK (purpose ~ '^[a-z_.]{1,40}$'),
  input_tokens   INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens  INTEGER NOT NULL CHECK (output_tokens >= 0),
  cost_usd       NUMERIC(10, 6) NOT NULL CHECK (cost_usd >= 0),
  latency_ms     INTEGER NOT NULL CHECK (latency_ms >= 0),
  outcome        TEXT NOT NULL CHECK (outcome ~ '^[a-z_:]{1,60}$'),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS vnext_model_spend_user_day_idx ON vnext_model_spend (tenant_id, user_id, at);

-- ── an account-keyed row must name an account the SAME user owns ───────────────────────────────────────────
-- Runs as the caller: google_accounts' own tenant policy applies, so it can only ever see the caller's tenant.
CREATE OR REPLACE FUNCTION vnext_account_owner_check() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.google_accounts g WHERE g.tenant_id = NEW.tenant_id AND g.id = NEW.google_account_id AND g.user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'vnext: account % is not owned by this user', NEW.google_account_id USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['vnext_enrollment', 'vnext_sources', 'vnext_event_log', 'vnext_send_decisions'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS vnext_account_owner ON %I', t);
    EXECUTE format('CREATE TRIGGER vnext_account_owner BEFORE INSERT OR UPDATE OF tenant_id, user_id, google_account_id ON %I FOR EACH ROW EXECUTE FUNCTION vnext_account_owner_check()', t);
  END LOOP;
END $$;

-- ── row security: FORCED, on tenant AND user, for every table ──────────────────────────────────────────────
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['vnext_enrollment', 'vnext_sources', 'vnext_event_log', 'vnext_readings', 'vnext_evidence', 'vnext_self_identities',
                           'vnext_user_actions', 'vnext_send_decisions', 'vnext_live_resolutions', 'vnext_situation_index', 'vnext_model_spend'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS vnext_own ON %I', t);
    EXECUTE format(
      'CREATE POLICY vnext_own ON %I USING (tenant_id = current_setting(''app.tenant_id'', true) AND user_id = current_setting(''app.user_id'', true)) '
      'WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true) AND user_id = current_setting(''app.user_id'', true))', t);
    -- The owner's policy exists for the SECURITY DEFINER functions below only (FORCE binds the owner too).
    EXECUTE format('DROP POLICY IF EXISTS vnext_owner_fn ON %I', t);
    EXECUTE format('CREATE POLICY vnext_owner_fn ON %I FOR ALL TO %I USING (true) WITH CHECK (true)', t, current_user);
  END LOOP;
END $$;

-- Least privilege for the runtime role, per column. Never DELETE. Never set seq (the sequence does). Enrollment (the
-- allow-list of ingested accounts) is the operator's: the runtime role may read it, never enroll itself.
-- Re-applied on every run: revoke first, so a narrower grant in a later version of this file takes effect.
REVOKE ALL ON
  vnext_enrollment, vnext_sources, vnext_event_log, vnext_readings, vnext_evidence, vnext_self_identities,
  vnext_user_actions, vnext_send_decisions, vnext_live_resolutions, vnext_situation_index, vnext_model_spend
FROM xaviour_app;
GRANT SELECT ON
  vnext_enrollment, vnext_sources, vnext_event_log, vnext_readings, vnext_evidence, vnext_self_identities,
  vnext_user_actions, vnext_send_decisions, vnext_live_resolutions, vnext_situation_index, vnext_model_spend
TO xaviour_app;
GRANT INSERT (id, tenant_id, user_id, google_account_id, source, type, dedupe_key, object_id, container_id, revision, occurred_at, observed_at,
              author, participants, title, reply_to, tokens, attachment_names, starts_at, category) ON vnext_event_log TO xaviour_app;
GRANT UPDATE (processed_at, deleted_at, situation_key) ON vnext_event_log TO xaviour_app;
GRANT INSERT ON vnext_sources, vnext_readings, vnext_evidence, vnext_self_identities, vnext_send_decisions, vnext_live_resolutions, vnext_situation_index, vnext_model_spend TO xaviour_app;
GRANT UPDATE (history_id, page_token, backfill_complete, verified_at, verified_until, last_error, reauth_required, lease_owner, lease_until, updated_at) ON vnext_sources TO xaviour_app;
GRANT UPDATE (revision, outcome, verdict, reader, items, read_at) ON vnext_readings TO xaviour_app;
GRANT UPDATE (value, claim_status, data) ON vnext_evidence TO xaviour_app;
GRANT UPDATE (revoked_at) ON vnext_self_identities TO xaviour_app;
GRANT UPDATE (status, draft_proposal_id, send_proposal_id, sent_message_id, reason, claim_owner, claim_until, updated_at) ON vnext_send_decisions TO xaviour_app;
GRANT UPDATE (open, attention_level, first_event_at, last_event_at, updated_at) ON vnext_situation_index TO xaviour_app;
-- The journal is append-only: INSERT without seq, no UPDATE at all.
GRANT INSERT (id, tenant_id, user_id, situation_key, based_on_seq, kind, action, params, card_version, created_at) ON vnext_user_actions TO xaviour_app;
REVOKE ALL ON SEQUENCE vnext_seq FROM xaviour_app;
GRANT USAGE, SELECT ON SEQUENCE vnext_seq TO xaviour_app;

-- ── routing: which accounts are enrolled (ids only), for the ingest worker before any tenant context ───────
CREATE OR REPLACE FUNCTION vnext_enrolled_accounts()
RETURNS TABLE (tenant_id TEXT, user_id TEXT, google_account_id UUID)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = pg_catalog, public AS $$
  SELECT e.tenant_id, e.user_id, e.google_account_id FROM public.vnext_enrollment e WHERE e.unenrolled_at IS NULL
$$;
REVOKE ALL ON FUNCTION vnext_enrolled_accounts() FROM PUBLIC, xaviour_app;
GRANT EXECUTE ON FUNCTION vnext_enrolled_accounts() TO xaviour_app;

-- ── retention (fix 4): whole Situations of the calling user, across all their accounts ───────────────────────
-- Closed and quiet past the window, or begun before the hold, go together with every event they hold (so a journal
-- anchor never goes while the rest of its Situation stays). Never an event no index has placed yet. Never a Situation
-- whose send may have reached the provider (sending or unknown): its hold must outlive retention. The windows are the
-- tightest across the user's enrolled accounts.
DROP FUNCTION IF EXISTS vnext_state_retention_sweep(UUID);
CREATE OR REPLACE FUNCTION vnext_state_retention_sweep()
RETURNS BIGINT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  tenant TEXT := current_setting('app.tenant_id', true);
  usr TEXT := current_setting('app.user_id', true);
  keep_days INTEGER; hold_days INTEGER; n BIGINT;
BEGIN
  IF tenant IS NULL OR tenant = '' OR usr IS NULL OR usr = '' THEN RAISE EXCEPTION 'vnext_state_retention_sweep: no tenant/user context'; END IF;
  SELECT min(e.retention_days), min(e.open_hold_days) INTO keep_days, hold_days FROM public.vnext_enrollment e
   WHERE e.tenant_id = tenant AND e.user_id = usr AND e.unenrolled_at IS NULL;
  IF keep_days IS NULL THEN RETURN 0; END IF;
  DELETE FROM public.vnext_event_log ev
   WHERE ev.tenant_id = tenant AND ev.user_id = usr AND ev.situation_key IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.vnext_situation_index s
                  WHERE s.tenant_id = ev.tenant_id AND s.user_id = ev.user_id AND s.situation_key = ev.situation_key
                    AND ((NOT s.open AND s.last_event_at < now() - make_interval(days => keep_days))
                         OR s.first_event_at < now() - make_interval(days => hold_days)))
     AND NOT EXISTS (SELECT 1 FROM public.vnext_send_decisions d
                       JOIN public.vnext_event_log a ON a.tenant_id = d.tenant_id AND a.user_id = d.user_id AND a.id = d.anchor_event_id
                      WHERE d.tenant_id = ev.tenant_id AND d.user_id = ev.user_id AND d.status IN ('sending', 'unknown')
                        AND (d.situation_key = ev.situation_key OR a.situation_key = ev.situation_key));  -- also after a regrouping moved the anchor
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM public.vnext_situation_index s WHERE s.tenant_id = tenant AND s.user_id = usr
     AND NOT EXISTS (SELECT 1 FROM public.vnext_event_log ev WHERE ev.tenant_id = s.tenant_id AND ev.user_id = s.user_id AND ev.situation_key = s.situation_key);
  DELETE FROM public.vnext_model_spend m WHERE m.tenant_id = tenant AND m.user_id = usr AND m.at < now() - interval '90 days';
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION vnext_state_retention_sweep() FROM PUBLIC, xaviour_app;
GRANT EXECUTE ON FUNCTION vnext_state_retention_sweep() TO xaviour_app;

-- ── un-enrollment: every vNext row of one account (and the user's own rows once no account is left) ───────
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
  END IF;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION vnext_state_purge_account(UUID) FROM PUBLIC, xaviour_app;
GRANT EXECUTE ON FUNCTION vnext_state_purge_account(UUID) TO xaviour_app;

RESET lock_timeout;
