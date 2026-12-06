-- Phase 3 hardening: scope the idempotency uniqueness to the PROPOSAL too.
-- Without proposal_id in the key, a reservation created under one proposal
-- could be matched (and its result replayed) for a different proposal with the
-- same action type — authorization/audit forgery, and a way to pre-empt an
-- undo slot. Forward-only; the old index is replaced.
DROP INDEX IF EXISTS action_executions_idempotency_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS action_executions_idempotency_uniq
  ON action_executions (tenant_id, user_id, google_account_id, proposal_id, action_type, idempotency_key);
