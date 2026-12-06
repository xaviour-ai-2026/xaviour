-- Early Access capacity gate (2026-09-23): production admission is a hard cap on
-- ADMITTED users instead of a hand-maintained email list. The list survives only
-- as the founder's override (see server/identity/googleSignin.ts).
--
-- Why a migration: xaviour_app runs under FORCEd RLS and can read only its own
-- tenant row, so it cannot count users and nothing atomic exists for "admit if
-- there is still a place". The same narrowly scoped SECURITY DEFINER pattern as
-- tidy_resumable_jobs() (0008) is used: one function, one table, EXECUTE only
-- for xaviour_app, fixed search_path, owner keeps NOBYPASSRLS semantics through
-- explicit owner-only policies. No existing policy is changed.
--
-- Numbered 0013 on purpose: 0010–0012 exist on another branch (mobile sessions,
-- message labels, thread states) and are independent of this file.

-- One row per admitted tenant. Content policy: ids and timestamps only.
CREATE TABLE IF NOT EXISTS early_access_admissions (
  tenant_id   TEXT PRIMARY KEY REFERENCES tenants(id),
  admitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source      TEXT NOT NULL CHECK (source IN ('backfill', 'signup', 'allowlist'))
);

ALTER TABLE early_access_admissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE early_access_admissions FORCE ROW LEVEL SECURITY;
-- The app may SEE its own admission only; it may never write a row directly.
DROP POLICY IF EXISTS tenant_self ON early_access_admissions;
CREATE POLICY tenant_self ON early_access_admissions
  FOR SELECT USING (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT ON early_access_admissions TO xaviour_app;

-- FORCE RLS binds the owner too: the definer function needs its own policies to
-- count and insert here, and to read tenants for the one-off backfill below.
-- Owner-only, never xaviour_app (mirrors pump_resume_owner in 0008).
DO $$
BEGIN
  EXECUTE format('DROP POLICY IF EXISTS early_access_owner ON early_access_admissions');
  EXECUTE format('CREATE POLICY early_access_owner ON early_access_admissions FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('DROP POLICY IF EXISTS early_access_owner_read ON tenants');
  EXECUTE format('CREATE POLICY early_access_owner_read ON tenants FOR SELECT TO %I USING (true)', current_user);
END $$;

-- Existing users count toward the cap: every tenant that exists today is admitted.
INSERT INTO early_access_admissions (tenant_id, source)
  SELECT id, 'backfill' FROM tenants
  ON CONFLICT (tenant_id) DO NOTHING;

-- The atomic admission. Runs INSIDE the caller's tenant transaction (app.tenant_id
-- already set to p_tenant, which is verified here), so the tenants/users WITH CHECK
-- policies still prove the rows it creates belong to the caller's own tenant.
--   already admitted            → admitted, nothing created (returning users always work)
--   places left, or p_override  → tenant + user + admission created together
--   otherwise                   → refused BEFORE any tenant/user row exists
-- A transaction-level advisory lock serialises concurrent admissions, so two
-- simultaneous sign-ups at the last place can never both be admitted.
CREATE OR REPLACE FUNCTION early_access_admit(p_tenant TEXT, p_user TEXT, p_cap INTEGER, p_override BOOLEAN)
RETURNS TABLE (admitted BOOLEAN, admitted_count INTEGER, created BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  n INTEGER;
BEGIN
  IF p_tenant IS DISTINCT FROM current_setting('app.tenant_id', true) THEN
    RAISE EXCEPTION 'early_access_admit: tenant context mismatch';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('early_access_admissions'));
  SELECT count(*)::integer INTO n FROM public.early_access_admissions;
  IF EXISTS (SELECT 1 FROM public.early_access_admissions a WHERE a.tenant_id = p_tenant) THEN
    RETURN QUERY SELECT true, n, false;
    RETURN;
  END IF;
  IF NOT p_override AND n >= p_cap THEN
    RETURN QUERY SELECT false, n, false;
    RETURN;
  END IF;
  INSERT INTO public.tenants (id) VALUES (p_tenant) ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (tenant_id, id) VALUES (p_tenant, p_user) ON CONFLICT (tenant_id, id) DO NOTHING;
  INSERT INTO public.early_access_admissions (tenant_id, source)
    VALUES (p_tenant, CASE WHEN p_override THEN 'allowlist' ELSE 'signup' END);
  RETURN QUERY SELECT true, n + 1, true;
END
$$;

REVOKE ALL ON FUNCTION early_access_admit(TEXT, TEXT, INTEGER, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION early_access_admit(TEXT, TEXT, INTEGER, BOOLEAN) TO xaviour_app;
