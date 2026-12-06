-- 0020 — Gmail labels on index rows (2026-10-08). Additive and idempotent; safe whether or not the column already exists.
--   message_refs.label_ids  the Gmail labels the decision engine reads (CATEGORY_*, IMPORTANT, STARRED), captured when the
--                           row was last fetched. '{}' (the default, and every row that predates this change) = never
--                           captured: the indexer backfills those in bounded steps on each sync. A captured row with no
--                           engine label holds the marker 'NONE', so a backfill never repeats and nothing is guessed.
-- Why: the Tidy preview and the job snapshot run the engine over these rows; without the Promotions category signal a
-- plain marketing message rarely reached the HIGH threshold, so the preview under-counted what the live gate would move.
-- The gate itself keeps reading live labels from Gmail immediately before every move; this column never replaces that.
ALTER TABLE message_refs ADD COLUMN IF NOT EXISTS label_ids TEXT[] NOT NULL DEFAULT '{}';
