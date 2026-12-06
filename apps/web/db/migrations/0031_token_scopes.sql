-- XAV-101: scoped bearer tokens for connected apps (first: the Lumen browser shell).
--
-- mobile_sessions already holds opaque, hashed, revocable `xms_` tokens (0010). Until now every token meant "the
-- whole user". This adds what a token MAY do:
--   scopes IS NULL      a full session, exactly as before (the iOS app's Google sign-in). Existing rows stay NULL,
--                       so nothing changes for them.
--   scopes = '{read}' / '{read,act}' / ...   a connected app's token: only routes that need one of these scopes
--                       answer it (server/identity/tokenScopes.ts decides which; anything unlisted is refused).
-- Additive and backwards compatible: one nullable column and one check. No data is rewritten, no policy or grant
-- changes (xaviour_app already has SELECT, INSERT, UPDATE; listing a user's own tokens uses the tenant policy).
-- The check allows only read and act: a `send` token cannot exist in the database at all until a later migration
-- allows it on purpose (owner's decision, 6 Dec 2026: no send in v1).
-- Safe to run twice.

ALTER TABLE mobile_sessions ADD COLUMN IF NOT EXISTS scopes TEXT[];

ALTER TABLE mobile_sessions DROP CONSTRAINT IF EXISTS mobile_sessions_scopes_known;
ALTER TABLE mobile_sessions ADD CONSTRAINT mobile_sessions_scopes_known
  CHECK (scopes IS NULL OR (cardinality(scopes) BETWEEN 1 AND 2 AND scopes <@ ARRAY['read', 'act']::TEXT[]));
