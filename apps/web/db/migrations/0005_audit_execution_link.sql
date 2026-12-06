-- Phase 3 wiring: the legacy Tidy audit trail records WHICH typed-action
-- execution actually performed the Gmail write, so Tidy's undo resolves through
-- server/actions/engine.ts (which recomputes the inverse action server-side)
-- instead of re-issuing label changes from pipeline code.
--
-- Additive and nullable on purpose: audit rows written before the engine keep
-- loading and keep showing in Tidy history; they simply carry no execution to
-- reverse, and the undo path says so rather than guessing.
-- Table-level grants already cover new columns, so no GRANT change is needed.

ALTER TABLE action_audit ADD COLUMN IF NOT EXISTS execution_id UUID;
