-- 0021 — operator erasure can delete a user's feedback (2026-11-04). Additive and idempotent.
-- user_feedback (0015) is FORCE RLS with INSERT/SELECT policies only, and the production owner is rds_superuser without
-- BYPASSRLS (probed 4 Nov), so scripts/erase-user.mjs could never remove the feedback of a user asking to be erased:
-- it stopped with "rows left in user_feedback" and changed nothing. This adds a DELETE policy for the owner only; the
-- runtime role (xaviour_app) still has no DELETE grant on the table.
DO $$
BEGIN
  EXECUTE format('DROP POLICY IF EXISTS feedback_owner_delete ON user_feedback');
  EXECUTE format('CREATE POLICY feedback_owner_delete ON user_feedback FOR DELETE TO %I USING (true)', current_user);
END $$;
