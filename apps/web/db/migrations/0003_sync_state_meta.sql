-- Phase 2 follow-up: free-form per-account sync metadata (index version,
-- sender-profile build anchors) lives in one jsonb column instead of a
-- column per counter. Forward-only.
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}';
