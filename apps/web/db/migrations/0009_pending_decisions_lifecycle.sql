-- Review persistence fix (2026-09-06). pending_decisions held only the proposal:
-- the card id (pendingId) and the lifecycle (created/resolved/resolution) lived
-- in memory only, so after any task restart every Review card came back with
-- no id (every verdict → "review item not found") and every resolved card
-- resurrected as open. Same isolation contract: RLS on this table is already
-- ENABLED + FORCED (0002); no policy, role or grant changes here.
ALTER TABLE pending_decisions ADD COLUMN IF NOT EXISTS pending_id  TEXT;
ALTER TABLE pending_decisions ADD COLUMN IF NOT EXISTS created_at  TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE pending_decisions ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE pending_decisions ADD COLUMN IF NOT EXISTS resolution  TEXT;
-- Backfill: the id has always been derived from the message id ("pend-<messageId>").
UPDATE pending_decisions SET pending_id = 'pend-' || message_id WHERE pending_id IS NULL;
ALTER TABLE pending_decisions ALTER COLUMN pending_id SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pending_decisions_pending_id_idx ON pending_decisions (tenant_id, pending_id);
