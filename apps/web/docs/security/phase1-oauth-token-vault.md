# Phase 1 Security Evidence — Google OAuth + Encrypted Token Vault
Date: 2026-08-24 · Scope: localhost development build (`apps/web`), Xaviour Development Web OAuth client only.
Everything below is implemented and test-proven — no aspirational controls. File references are the evidence.

## OAuth flow
Authorization Code flow with offline access ([oauthFlow.ts](../../server/google/oauthFlow.ts)).
`/api/auth/google/start` requires an authenticated app session (401 otherwise), creates a
state+PKCE transaction bound to that session, and redirects to Google with exactly the two
approved DATA scopes (`gmail.modify`, `calendar.events`) plus the standard OIDC identity scopes `openid email`,
which carry no Google-data access and exist solely so the exchange returns the ID token used
for `sub` binding ([oauthConfig.ts](../../server/google/oauthConfig.ts));
`calendar.readonly` was removed. **Scope reduction (2026-09-01, Phases 2–3A of the permission audit):**
`calendar.events.freebusy` and `calendar.calendarlist.readonly` were dropped because no code path
called them. `calendar.events` is kept because the product makes exactly two Calendar calls on the
primary calendar ([calendar.ts](../../server/google/calendar.ts)): `events.list` (today's events)
and `events.insert` (Phase 3A — the confirmed CREATE_CALENDAR_EVENT action, which also carries the
attendee list so Google sends the invitations via `sendUpdates=all`). The write scope includes read
access, so `calendar.events.readonly` is deliberately not requested alongside it. Existing grants
already carry `calendar.events`, so no connected user is forced back through consent.
`include_granted_scopes=false` prevents silent scope widening.
Redirect URI is config-driven: development → `http://localhost:3000/api/auth/google/callback`,
production → `https://app.xaviour.ai/api/auth/google/callback` (structurally present, never
exercised in Phase 1).

## State / CSRF design
State = HMAC-SHA256-signed `{txnId, sessionId, exp}` (key HKDF-derived from the KEK,
[crypto/index.ts](../../server/crypto/index.ts)); no OAuth secret material inside state.
Server side, each transaction lives in a single-use store with a 10-minute TTL
([txnStore.ts](../../server/google/txnStore.ts)); `consume()` is fetch-and-delete, so replay
finds nothing. The callback rejects, in order: missing state, bad signature, expiry, replay,
and session/user mismatch (both the signed payload AND the stored transaction must match the
caller's session) — all BEFORE any token-endpoint call.
Tests: `oauthFlow.test.ts` "state protection" (valid / missing / altered / expired / replayed /
foreign-session; the altered and foreign cases assert zero token-endpoint calls).

## PKCE design
S256 per transaction: 64-char random `code_verifier` held only in the transaction record;
`code_challenge = base64url(sha256(verifier))` on the authorization request; verifier sent on
exchange. Tests: "PKCE" suite proves the exchanged verifier hashes to the challenge sent, and
that each transaction's verifier is bound to its own state.

## Token lifecycle
- Refresh tokens: encrypted immediately on receipt, persisted only in the vault (below).
- Access tokens: memory-only, per-account cache in [tokenBroker.ts](../../server/google/tokenBroker.ts);
  primed from the exchange, refreshed 60 s before expiry, concurrent refreshes per account
  coalesce into one Google call. Tests: "memory-only access tokens" (never in persisted rows),
  "refresh isolation" (accounts A/B never cross; single-flight per account), expiry-margin test.
- `invalid_grant` → account flagged `reconnect_required_at`, cache evicted, typed
  `ReconnectRequiredError` raised; subsequent calls fail fast on the flag without hitting Google
  (test proves exactly one refresh attempt). No Gmail/Calendar call can execute on a flagged or
  revoked account ([accountContext.ts](../../server/google/accountContext.ts) excludes them;
  the broker refuses them).
- Reconnect: same user re-consenting updates the SAME row (new token material, flags cleared) —
  deterministic, test-proven. Google Testing-mode 7-day refresh expiry is expected behaviour and
  lands in this controlled reconnect path.

## Encryption boundary
Envelope encryption ([tokenCipher.ts](../../server/crypto/tokenCipher.ts),
[KeyEncryptionService.ts](../../server/crypto/KeyEncryptionService.ts)): per-row random 32-byte
DEK → AES-256-GCM over the refresh token; DEK wrapped by the KeyEncryptionService (local
AES-256-GCM KEK in Phase 1). BOTH layers use the canonical owner context
`{tenantId, userId, googleSub}` as GCM AAD, so decryption under any other owner fails
authentication (not garbling). `key_version` is stored for lazy re-wrap on rotation.
The KeyEncryptionService interface mirrors KMS Encrypt/Decrypt with EncryptionContext, so Phase 5
replaces `LocalKekService` with a KMS-backed implementation without touching OAuth/vault logic.
Tests: vault.test.ts — plaintext absent from rows; correct-context decrypt; wrong-tenant and
wrong-user decrypts rejected; cipher-layer cross-context rejection. No custom cryptography —
Node's AES-256-GCM/HKDF/HMAC primitives only.

## Secrets boundary
All secrets via the SecretProvider abstraction ([secrets/](../../server/secrets/)) backed by the
1Password CLI. Per-environment OAuth items: `google_oauth_client_id/secret` resolve to
the development item under `XAVIOUR_ENV=development` (default) and the production item
only under an explicit `XAVIOUR_ENV=production` — the selection lives in ONE function, so no other
module can load prod credentials. The KEK is its own item; item names are configurable via env,
values never touch files, the DB, or logs. Nothing is hardcoded; the repo contains no secret values.

## Google account binding
Identity comes from the ID token returned by Google's token endpoint in the same TLS exchange:
`sub` (stable subject) is the identity key; `email` is display metadata only. Issuer and audience
(must equal our client_id) are checked; a wrong-audience token is rejected ("identity_missing")
with nothing stored. Known limitation (documented, accepted for Phase 1): the ID token's JWS
signature is not verified against Google's JWKS — acceptable only because the token arrives
directly from Google over TLS, never from the browser; JWKS verification is a Phase 5 hardening item.
Connections are unique per `(tenant_id, google_sub)` (DB unique index + vault check). The same
Google account connected by a DIFFERENT user is refused (`DuplicateAccountError` → HTTP 409) —
user A's connection can never be silently overwritten (test-proven).

## Granted-scope behaviour
The scopes PERSISTED are the ones Google's token response actually granted, never the requested
set (test: Gmail-only grant persists exactly one scope). Capabilities are derived from granted
scopes ([vault/index.ts](../../server/vault/index.ts) `capabilitiesOf`); every Gmail/Calendar
client call checks its capability first and fails closed with a typed `MissingCapabilityError`
("reconnect to grant it") instead of an opaque Google 403. Missing Calendar scopes leave Gmail
fully usable (test-proven).

## Revocation behaviour
Disconnect ([vault.disconnect](../../server/vault/index.ts)) is ownership-checked, then:
revoke the refresh token at `oauth2.googleapis.com/revoke` FIRST → only on success null the
ciphertext/wrapped DEK, set `revoked_at`, evict the memory token. Google 400 (already-invalid
token) counts as dead-credential success. A 5xx/network failure keeps the material, stamps
`revoke_failed_at`, and returns an explicit failure (HTTP 502 "NOT fully disconnected — retry") —
disconnection is never claimed silently. Minimal audit metadata (ids, timestamps, scopes) is
retained after disconnect. Tests: revocation invoked with the real credential; material destroyed
on success; kept + failure recorded on 5xx; cross-user disconnect refused.

## Data at rest (Phase 1 store)
`google_accounts` table ([db/migrations/0001_google_accounts.sql](../../db/migrations/0001_google_accounts.sql))
in a LOCAL `xaviour_local` database; the migration runner refuses to run against the deployed
landing-page database names. Only minimal identity/OAuth state is persisted — no mailbox data.
Product JSON state migration is deliberately out of scope (Phase 2).

## Manual two-account validation (performed by the owner, 2026-08-24)
With two controlled Google test accounts against the development OAuth client on
localhost: A and B connected in separate browser sessions; distinct Xaviour account ids and
distinct Google `sub` values; each session's status endpoint exposed only its own account;
disconnect of A returned 200, populated `revoked_at`, destroyed A's token material, and left B
fully connected and unaffected. Cross-user/account isolation and disconnect isolation are
therefore proven against real Google, not only in unit tests.

## Reconnect UX and semantics
Connection state is derived purely from vault rows (`connectionStateOf`: never / connected /
reconnect_required) and served by the session-gated `/api/auth/google/status` endpoint
(no tokens, no scopes, no Google call). The header chip surfaces "Google not connected" /
"Google disconnected" with a **Connect Google / Reconnect Google** action that links to the
SAME protected `/api/auth/google/start` entry — there is no separate reconnect flow, so
state/PKCE/session binding apply identically. Reconnect of the same `google_sub` reuses the
existing row (same accountId), replaces the encrypted material, persists newly granted scopes,
and clears `revoked_at`/`reconnect_required_at`; a reconnect that returns no fresh refresh
token on a revoked row is refused; a different Google identity follows the normal
duplicate-account policy (never a silent replacement). Tests: vault "reconnect lifecycle"
suite (7 cases: state derivation for revoked and invalid_grant, same-row/same-id reuse,
material replacement, flag clearing, scope/capability update, no-token refusal, A/B
independence, cross-user refusal on a revoked row).

## Tests proving these properties
31 deterministic node:test cases, no network, Google faked at the fetch boundary, secrets/KEK
injected in-memory:
- `server/google/oauthFlow.test.ts` (15) — request shape/scopes, state × 6, PKCE × 2, identity
  binding × 4 incl. duplicate/reconnect, log-hygiene sweep (refresh token + client secret never
  in console output or at-rest rows).
- `server/vault/vault.test.ts` (17) — encryption at rest, context binding × 3, capabilities,
  disconnect/revocation × 4, reconnect lifecycle × 7.
- `server/google/tokenBroker.test.ts` (6) — A/B isolation under concurrency, single-flight,
  expiry margin, invalid_grant (exactly one attempt), memory-only tokens, log hygiene.
Run: `pnpm test:oauth && pnpm test:vault && pnpm test:broker` (wired into `pnpm test`).
