-- 0019 — vNext early beta: capped self-enrolment and welcome eligibility (2026-10-07). Additive and idempotent.
--   vnext_enrollment.seat                 TRUE when the row takes one of the public beta seats; FALSE for internal/operator rows
--   vnext_enrollment.welcome_eligible_at  set once, when a public (seat) enrolment completes; NULL for internal rows
--   vnext_enrollment.welcome_sent_at      set by the (future) sender, never by this migration or the app's enrol path
--   vnext_beta_seats_used()               SECURITY DEFINER count of active seat rows (no tenant context needed: a count only)
--   vnext_beta_enroll(...)                SECURITY DEFINER enrolment under an advisory lock: idempotent for an already-enrolled
--                                         user, refuses the (cap + 1)th public seat, never counts internal rows, and requires
--                                         the caller's tenant context (same shape as early_access_admit, 0013).
-- The runtime role keeps SELECT only on vnext_enrollment (0017): enrolment happens through the function or the operator.
-- Rows that exist before this migration were enrolled by the operator and are internal: seat = FALSE, no welcome.

ALTER TABLE vnext_enrollment ADD COLUMN IF NOT EXISTS seat BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE vnext_enrollment ADD COLUMN IF NOT EXISTS welcome_eligible_at TIMESTAMPTZ;
ALTER TABLE vnext_enrollment ADD COLUMN IF NOT EXISTS welcome_sent_at TIMESTAMPTZ;

DO $$
BEGIN
  -- One-time backfill, guarded so a re-run never flips a public seat back to internal.
  IF NOT EXISTS (SELECT 1 FROM vnext_enrollment WHERE welcome_eligible_at IS NOT NULL) THEN
    UPDATE vnext_enrollment SET seat = FALSE WHERE seat = TRUE;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION vnext_beta_seats_used()
RETURNS INTEGER
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT count(DISTINCT (e.tenant_id, e.user_id))::integer FROM public.vnext_enrollment e WHERE e.seat AND e.unenrolled_at IS NULL
$$;
REVOKE ALL ON FUNCTION vnext_beta_seats_used() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vnext_beta_seats_used() TO xaviour_app;

CREATE OR REPLACE FUNCTION vnext_beta_enroll(p_tenant TEXT, p_user TEXT, p_account UUID, p_cap INTEGER, p_internal BOOLEAN)
RETURNS TABLE (enrolled BOOLEAN, seats_used INTEGER, created BOOLEAN, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  n INTEGER;
BEGIN
  IF p_tenant IS DISTINCT FROM current_setting('app.tenant_id', true) OR p_user IS DISTINCT FROM current_setting('app.user_id', true) THEN
    RAISE EXCEPTION 'vnext_beta_enroll: tenant/user context mismatch';
  END IF;
  -- The account must be this user's own, connected Google account; the row trigger (0017) enforces ownership on insert too.
  IF NOT EXISTS (SELECT 1 FROM public.google_accounts g WHERE g.tenant_id = p_tenant AND g.user_id = p_user AND g.id = p_account
                 AND g.revoked_at IS NULL AND g.encrypted_refresh_token IS NOT NULL) THEN
    RETURN QUERY SELECT false, public.vnext_beta_seats_used(), false, 'not_connected'::text;
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('vnext_enrollment_beta'));
  n := public.vnext_beta_seats_used();
  IF EXISTS (SELECT 1 FROM public.vnext_enrollment e WHERE e.tenant_id = p_tenant AND e.user_id = p_user AND e.unenrolled_at IS NULL) THEN
    RETURN QUERY SELECT true, n, false, 'already'::text;
    RETURN;
  END IF;
  IF NOT p_internal AND n >= p_cap THEN
    RETURN QUERY SELECT false, n, false, 'full'::text;
    RETURN;
  END IF;
  INSERT INTO public.vnext_enrollment (tenant_id, user_id, google_account_id, seat, welcome_eligible_at)
    VALUES (p_tenant, p_user, p_account, NOT p_internal, CASE WHEN p_internal THEN NULL ELSE now() END)
    ON CONFLICT (tenant_id, google_account_id) DO UPDATE
      SET unenrolled_at = NULL, seat = EXCLUDED.seat,
          welcome_eligible_at = coalesce(public.vnext_enrollment.welcome_eligible_at, EXCLUDED.welcome_eligible_at);
  RETURN QUERY SELECT true, CASE WHEN p_internal THEN n ELSE n + 1 END, true, 'enrolled'::text;
END
$$;
REVOKE ALL ON FUNCTION vnext_beta_enroll(TEXT, TEXT, UUID, INTEGER, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vnext_beta_enroll(TEXT, TEXT, UUID, INTEGER, BOOLEAN) TO xaviour_app;
