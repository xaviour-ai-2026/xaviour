-- 0028_vnext_memory_rules_paused.sql — Brief memory: a rule can be paused and switched back on (2026-11-19).
-- Approved by the owner on 19 Nov 2026 ("Yes, add the toggle") for release 110.
-- Why: Settings › Memory could only forget a rule for good. A paused rule stays listed, stops applying (the Brief shows
-- that sender's mail again), and can be switched back on without teaching it again.
-- One nullable column on vnext_memory_rules (0025). Nothing existing changes: every rule starts not paused, and an
-- image that does not know the column runs unchanged with it applied (it simply keeps applying paused rules).
-- Least privilege: the app may set or clear paused_at, as it may set revoked_at. Still no DELETE, no rewriting a rule.
-- Idempotent: the runners re-apply every file each run.

SET lock_timeout = '10s';

ALTER TABLE vnext_memory_rules ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;
GRANT UPDATE (paused_at) ON vnext_memory_rules TO xaviour_app;
