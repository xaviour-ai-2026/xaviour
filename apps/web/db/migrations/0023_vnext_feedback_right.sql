-- 0023_vnext_feedback_right.sql — vNext journal: one more allowed correction name, 'xaviour_got_this_right'
-- (first feedback-to-learning increment, 2026-11-12). LOCAL ONLY: written, and applied to the local database alone.
-- Applying it to production needs the owner's explicit YES.
-- Why: the journal (0017, vnext_user_actions) accepts a closed list of action names. "Xaviour got this right" is new
-- positive feedback, kept like any correction and replayed on rebuild. Nothing else changes: no column, no table, no
-- grant, no policy. The remembered "It was me" and the optional reason on "got this wrong" need no schema change (the
-- first is rebuilt from the existing 'acknowledge' entry, the second already travels in params).
-- RELEASE ORDER: apply this BEFORE any image that offers the new correction, and before XAVIOUR_VNEXT_RECONCILE_USER
-- is ever set in production. Only that owner-only switch offers it, so while the variable is unset no image writes
-- the new name. An older image runs unchanged with it applied, so an app rollback never needs this undone.
-- Idempotent (DROP IF EXISTS, then ADD): the runners re-apply every file each run. The lock is brief; the check
-- re-validates the journal's existing rows, all of which carry names from the old list.

SET lock_timeout = '10s';

ALTER TABLE vnext_user_actions DROP CONSTRAINT IF EXISTS vnext_user_actions_action_check;
ALTER TABLE vnext_user_actions ADD CONSTRAINT vnext_user_actions_action_check
  CHECK (action IN ('acknowledge', 'defer', 'confirm_settled', 'still_open', 'mark_read',
                    'this_is_mine', 'not_mine', 'someone_else_owns', 'already_handled', 'not_important',
                    'xaviour_got_this_wrong', 'xaviour_got_this_right'));
