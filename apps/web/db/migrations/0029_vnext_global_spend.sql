-- 0029_vnext_global_spend.sql — one number for the fleet's model spend today (2026-11-19).
-- Why: release 112 opens the Brief to every admitted user. Each user already has a daily model cap, but nothing
-- bounded the total. The app now stops background reading before the total reaches a configured ceiling
-- (XAVIOUR_VNEXT_MODEL_GLOBAL_DAILY_USD). vnext_model_spend is under row security per tenant and user, so the app role
-- cannot sum across users itself; this function returns exactly one figure and nothing else.
-- Content: a single number. No tenant, no user, no row is exposed.
-- No table changes. An image that does not call the function runs unchanged with it present.
-- The same narrowly scoped SECURITY DEFINER pattern as vnext_enrolled_accounts() (0017).
-- Idempotent: the runners re-apply every file each run.

SET lock_timeout = '10s';

CREATE OR REPLACE FUNCTION vnext_model_spend_today()
RETURNS double precision
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = pg_catalog, public AS $$
  SELECT coalesce(sum(cost_usd), 0)::double precision FROM public.vnext_model_spend WHERE at >= date_trunc('day', now());
$$;
REVOKE ALL ON FUNCTION vnext_model_spend_today() FROM PUBLIC, xaviour_app;
GRANT EXECUTE ON FUNCTION vnext_model_spend_today() TO xaviour_app;
