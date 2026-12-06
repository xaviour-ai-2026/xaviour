-- vNext Phase 3A shadow tables. LOCAL DEVELOPMENT DATABASE ONLY.
--
-- This file lives under vnext/migrations on purpose: the production migration path lists
-- apps/web/db/migrations (non-recursive readdir, Dockerfile copies that directory alone), so this
-- file is not discoverable by it. It is applied by vnext/tools/db-migrate-vnext-local.mjs, which
-- refuses any non-local host or a database named like the deployed ones.
--
-- Additive, idempotent (IF NOT EXISTS), touches no existing table, policy or grant. Same tenancy
-- contract as 0002/0004/0008: tenant_id in every primary key, RLS enabled AND forced, policy on
-- current_setting('app.tenant_id'), runtime role xaviour_app (NOBYPASSRLS), narrow SECURITY DEFINER
-- helpers instead of blanket grants.
--
-- Content rule: no table has a body, excerpt, prompt or model-output column. Recipient addresses are
-- stored (vnext_events.participants) because identity correlation needs them; they are tenant-scoped,
-- never logged (vnext_request_log has no address column), never copied into turn or model-usage rows,
-- and purged by vnext_purge_account() on unenrollment.

-- ── enrollment: explicit allow-list; empty means the shadow does nothing ────────────────────────
CREATE TABLE IF NOT EXISTS vnext_shadow_enrollment (
  tenant_id          TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  enrolled_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  unenrolled_at      TIMESTAMPTZ,
  retention_days     INTEGER NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 30),
  PRIMARY KEY (tenant_id, google_account_id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);

-- ── source cursor and lease (vNext's own; never reads or moves sync_state) ──────────────────────
CREATE TABLE IF NOT EXISTS vnext_source_cursors (
  tenant_id            TEXT NOT NULL,
  google_account_id    UUID NOT NULL,
  history_id           TEXT,
  backfill_page_token  TEXT,
  backfill_complete    BOOLEAN NOT NULL DEFAULT false,
  verified_at          TIMESTAMPTZ,
  verified_until       TIMESTAMPTZ,
  last_error           TEXT,                      -- failure family only, never a payload
  reauth_required      BOOLEAN NOT NULL DEFAULT false,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, google_account_id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

-- ── normalized events: ids, headers, participants, flags. No body column. ───────────────────────
CREATE TABLE IF NOT EXISTS vnext_events (
  tenant_id          TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  id                 TEXT NOT NULL,
  dedupe_key         TEXT NOT NULL,
  source             TEXT NOT NULL,
  type               TEXT NOT NULL,
  object_id          TEXT NOT NULL,
  container_id       TEXT NOT NULL,
  revision           TEXT NOT NULL,
  occurred_at        TIMESTAMPTZ NOT NULL,
  observed_at        TIMESTAMPTZ NOT NULL,
  author             TEXT NOT NULL,
  participants       TEXT[] NOT NULL DEFAULT '{}',
  title              TEXT NOT NULL DEFAULT '',
  reply_to           TEXT,
  tokens             TEXT[] NOT NULL DEFAULT '{}',
  attachment_names   TEXT[] NOT NULL DEFAULT '{}',
  category           TEXT NOT NULL,               -- deterministic pre-filter class (human, sent, notification, ...)
  processed_at       TIMESTAMPTZ,
  deleted_at         TIMESTAMPTZ,                 -- provider deletion: links retracted, items purged
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS vnext_events_account_idx ON vnext_events (tenant_id, google_account_id, occurred_at);

-- ── Situations, links, derived items, turns: the slice's durable state ──────────────────────────
CREATE TABLE IF NOT EXISTS vnext_situations (
  tenant_id          TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  id                 TEXT NOT NULL,
  state              TEXT NOT NULL,
  state_cause        TEXT NOT NULL,
  kind               TEXT NOT NULL,
  understanding      TEXT NOT NULL,
  data               JSONB NOT NULL,              -- the Situation row (titles, assessment, lineage); no content
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, google_account_id) REFERENCES google_accounts(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS vnext_links (
  tenant_id     TEXT NOT NULL,
  id            TEXT NOT NULL,
  situation_id  TEXT NOT NULL,
  event_id      TEXT NOT NULL,
  tier          TEXT NOT NULL,
  status        TEXT NOT NULL,
  data          JSONB NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES vnext_events(tenant_id, id) ON DELETE CASCADE
);

-- Restricted derived metadata: short labels and typed values only. The CHECK pins the 160-char cap for
-- every label field the slice knows, so a longer string cannot be stored by any code path.
CREATE TABLE IF NOT EXISTS vnext_items (
  tenant_id   TEXT NOT NULL,
  id          TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  kind        TEXT NOT NULL,
  derived_by  TEXT NOT NULL,
  data        JSONB NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES vnext_events(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT vnext_items_label_cap CHECK (
    coalesce(length(data->>'text'), 0) <= 160 AND coalesce(length(data->>'what'), 0) <= 160 AND coalesce(length(data->>'label'), 0) <= 160
  )
);

CREATE TABLE IF NOT EXISTS vnext_turns (
  tenant_id     TEXT NOT NULL,
  id            TEXT NOT NULL,
  situation_id  TEXT NOT NULL,
  trigger       TEXT NOT NULL,
  at            TIMESTAMPTZ NOT NULL,
  data          JSONB NOT NULL,                   -- content-free TurnRecord: codes, counts, hashes
  PRIMARY KEY (tenant_id, id)
);

-- User marks (ids only). Unused in the shadow; present for parity with the slice.
CREATE TABLE IF NOT EXISTS vnext_marks (
  tenant_id  TEXT NOT NULL,
  kind       TEXT NOT NULL,
  item_id    TEXT NOT NULL,
  PRIMARY KEY (tenant_id, kind, item_id)
);

-- ── operational records: content-free by construction ──────────────────────────────────────────
-- Request log: method is pinned to GET at the database level too. No address, no query string, no payload.
CREATE TABLE IF NOT EXISTS vnext_request_log (
  tenant_id          TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  id                 BIGSERIAL,
  at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  method             TEXT NOT NULL CHECK (method = 'GET'),
  path               TEXT NOT NULL,               -- endpoint with ids and query string stripped
  status             INTEGER NOT NULL,
  latency_ms         INTEGER NOT NULL,
  quota_units        INTEGER NOT NULL DEFAULT 0,  -- [UNVERIFIED] Gmail per-method cost table, see gmailTransport.ts
  attempt            INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id)
);

-- Model usage: class, model, tokens, cost, latency, outcome. Never a prompt or an output.
CREATE TABLE IF NOT EXISTS vnext_model_usage (
  tenant_id      TEXT NOT NULL,
  id             BIGSERIAL,
  at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  model_class    TEXT NOT NULL,
  model_id       TEXT NOT NULL,
  purpose        TEXT NOT NULL,
  input_tokens   INTEGER NOT NULL,
  output_tokens  INTEGER NOT NULL,
  cost_usd       NUMERIC(10,6) NOT NULL,
  latency_ms     INTEGER NOT NULL,
  outcome        TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

-- Shadow observations: what vNext concluded per Situation per pull, for the evaluation report.
CREATE TABLE IF NOT EXISTS vnext_shadow_observations (
  tenant_id          TEXT NOT NULL,
  google_account_id  UUID NOT NULL,
  id                 BIGSERIAL,
  at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  situation_id       TEXT,
  data               JSONB NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

-- ── RLS: enabled + forced on every table; fail-closed without tenant context ────────────────────
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'vnext_shadow_enrollment','vnext_source_cursors','vnext_events','vnext_situations','vnext_links',
    'vnext_items','vnext_turns','vnext_marks','vnext_request_log','vnext_model_usage','vnext_shadow_observations'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END $$;

-- The runtime role reads and writes within its tenant. No DELETE: deletion goes through the two
-- narrow functions below, so retention and un-enrollment are the only paths that remove rows.
GRANT SELECT, INSERT, UPDATE ON
  vnext_shadow_enrollment, vnext_source_cursors, vnext_events, vnext_situations, vnext_links,
  vnext_items, vnext_turns, vnext_marks, vnext_request_log, vnext_model_usage, vnext_shadow_observations
TO xaviour_app;
GRANT USAGE, SELECT ON SEQUENCE vnext_request_log_id_seq, vnext_model_usage_id_seq, vnext_shadow_observations_id_seq TO xaviour_app;

-- ── routing helper: which accounts are enrolled (ids only), following tidy_resumable_jobs() ───────
DO $$
BEGIN
  EXECUTE format('DROP POLICY IF EXISTS vnext_enrollment_owner ON vnext_shadow_enrollment');
  EXECUTE format('CREATE POLICY vnext_enrollment_owner ON vnext_shadow_enrollment FOR SELECT TO %I USING (true)', current_user);
END $$;

CREATE OR REPLACE FUNCTION vnext_shadow_enrolled_accounts()
RETURNS TABLE (tenant_id TEXT, user_id TEXT, google_account_id UUID, retention_days INTEGER)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT e.tenant_id, e.user_id, e.google_account_id, e.retention_days
  FROM public.vnext_shadow_enrollment e
  WHERE e.unenrolled_at IS NULL
$$;
REVOKE ALL ON FUNCTION vnext_shadow_enrolled_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vnext_shadow_enrolled_accounts() TO xaviour_app;

-- ── purge on un-enrollment: every vNext row of one account, within the caller's tenant ────────────
-- Runs as the owner (FORCE RLS binds the owner too, hence the owner policies) but takes the tenant from
-- the session context, so xaviour_app can only ever purge inside the tenant it has SET LOCAL.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'vnext_source_cursors','vnext_events','vnext_situations','vnext_links','vnext_items','vnext_turns',
    'vnext_marks','vnext_request_log','vnext_model_usage','vnext_shadow_observations','vnext_shadow_enrollment'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS vnext_owner_purge ON %I', t);
    EXECUTE format('CREATE POLICY vnext_owner_purge ON %I FOR ALL TO %I USING (true) WITH CHECK (true)', t, current_user);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION vnext_purge_account(p_account UUID)
RETURNS TABLE (tbl TEXT, removed BIGINT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE tenant TEXT := current_setting('app.tenant_id', true); n BIGINT;
BEGIN
  IF tenant IS NULL OR tenant = '' THEN RAISE EXCEPTION 'vnext_purge_account: no tenant context'; END IF;
  -- Children first; vnext_links / vnext_items also cascade from vnext_events.
  DELETE FROM public.vnext_turns WHERE tenant_id = tenant AND situation_id IN (SELECT id FROM public.vnext_situations WHERE tenant_id = tenant AND google_account_id = p_account); GET DIAGNOSTICS n = ROW_COUNT; tbl := 'vnext_turns'; removed := n; RETURN NEXT;
  DELETE FROM public.vnext_shadow_observations WHERE tenant_id = tenant AND google_account_id = p_account; GET DIAGNOSTICS n = ROW_COUNT; tbl := 'vnext_shadow_observations'; removed := n; RETURN NEXT;
  DELETE FROM public.vnext_request_log WHERE tenant_id = tenant AND google_account_id = p_account; GET DIAGNOSTICS n = ROW_COUNT; tbl := 'vnext_request_log'; removed := n; RETURN NEXT;
  DELETE FROM public.vnext_situations WHERE tenant_id = tenant AND google_account_id = p_account; GET DIAGNOSTICS n = ROW_COUNT; tbl := 'vnext_situations'; removed := n; RETURN NEXT;
  DELETE FROM public.vnext_events WHERE tenant_id = tenant AND google_account_id = p_account; GET DIAGNOSTICS n = ROW_COUNT; tbl := 'vnext_events'; removed := n; RETURN NEXT;
  DELETE FROM public.vnext_source_cursors WHERE tenant_id = tenant AND google_account_id = p_account; GET DIAGNOSTICS n = ROW_COUNT; tbl := 'vnext_source_cursors'; removed := n; RETURN NEXT;
  -- Marks and model usage are not account-keyed; they are per tenant and go with the last account.
  IF NOT EXISTS (SELECT 1 FROM public.vnext_shadow_enrollment WHERE tenant_id = tenant AND google_account_id <> p_account AND unenrolled_at IS NULL) THEN
    DELETE FROM public.vnext_marks WHERE tenant_id = tenant; GET DIAGNOSTICS n = ROW_COUNT; tbl := 'vnext_marks'; removed := n; RETURN NEXT;
    DELETE FROM public.vnext_model_usage WHERE tenant_id = tenant; GET DIAGNOSTICS n = ROW_COUNT; tbl := 'vnext_model_usage'; removed := n; RETURN NEXT;
  END IF;
  UPDATE public.vnext_shadow_enrollment SET unenrolled_at = coalesce(unenrolled_at, now()) WHERE tenant_id = tenant AND google_account_id = p_account;
  RETURN;
END $$;
REVOKE ALL ON FUNCTION vnext_purge_account(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vnext_purge_account(UUID) TO xaviour_app;

-- ── retention: events older than the account's window, with their links and items (cascade) ──────
CREATE OR REPLACE FUNCTION vnext_retention_sweep(p_account UUID)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE tenant TEXT := current_setting('app.tenant_id', true); days INTEGER; n BIGINT;
BEGIN
  IF tenant IS NULL OR tenant = '' THEN RAISE EXCEPTION 'vnext_retention_sweep: no tenant context'; END IF;
  SELECT retention_days INTO days FROM public.vnext_shadow_enrollment WHERE tenant_id = tenant AND google_account_id = p_account;
  IF days IS NULL THEN RETURN 0; END IF;
  DELETE FROM public.vnext_events WHERE tenant_id = tenant AND google_account_id = p_account AND occurred_at < now() - make_interval(days => days);
  GET DIAGNOSTICS n = ROW_COUNT;
  -- Operational rows keep 90 days (content-free), per the plan's classification.
  DELETE FROM public.vnext_request_log WHERE tenant_id = tenant AND google_account_id = p_account AND at < now() - interval '90 days';
  DELETE FROM public.vnext_turns WHERE tenant_id = tenant AND at < now() - interval '90 days';
  DELETE FROM public.vnext_model_usage WHERE tenant_id = tenant AND at < now() - interval '90 days';
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION vnext_retention_sweep(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vnext_retention_sweep(UUID) TO xaviour_app;
