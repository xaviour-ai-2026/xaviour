# Phase 2 Security Evidence — Tenant Schema, RLS, Durable-State Isolation
Date: 2026-08-24 · Scope: local development build (`apps/web` + local PostgreSQL 17 `xaviour_local`).
Everything below is implemented and test-proven; no AWS/GCP controls are claimed.

## Schema / table list
Migrations `db/migrations/0002_tenancy_rls.sql` + `0003_sync_state_meta.sql` (forward-only, idempotent,
non-destructive — existing Phase 1 `google_accounts` rows survive and are retro-linked):

| Table | Scope keys | Content |
|---|---|---|
| `tenants` | id | tenant registry |
| `users` | (tenant_id, id) PK | users exist only inside their tenant |
| `google_accounts` | tenant_id, user_id (+ new FKs) | Phase 1 vault, unchanged columns |
| `message_refs` | tenant, account | Gmail id/thread/sender/subject/labels — header metadata, never bodies |
| `sync_state` | tenant, account | history cursor, index meta (jsonb) |
| `decisions` | tenant, user, account? | decision ledger (signals, confidence, responses, AI metadata) |
| `action_audit` | tenant, user, account? | executed-action audit with undo linkage |
| `learned_rules` | tenant, user | confirmed user rules |
| `sender_profiles` | tenant, account | derived sender relationship state |
| `pending_decisions` | tenant, user, account? | review queue |
| `actionable_states` | tenant, user | commitment/actionable family state |

Cross-tenant relationships are impossible at schema level: child tables FK on **composite**
`(tenant_id, google_account_id) → google_accounts(tenant_id, id)` and `(tenant_id, user_id) →
users(tenant_id, id)`, so a decision in tenant A referencing tenant B's account fails the FK even
if application code is buggy (test-proven).

## Tenant ownership model & trusted context flow
```
authenticated request → AuthenticatedUser {userId, tenantId, sessionId}   (Phase 1, server-side only)
  → withTenantTransaction(user, fn)                                        (server/db/index.ts)
      BEGIN
      set_config('app.tenant_id'/'app.user_id', …, true)   ← transaction-LOCAL
      …repository SQL…
      COMMIT / ROLLBACK                                     ← context evaporates either way
  → PostgreSQL RLS decides row visibility
```
`tenant_id` is never accepted from browser JSON/query/body anywhere; the only source is the
session identity. Id shapes are validated before entering `set_config` (defense in depth).

## RLS architecture
- Every tenant-bearing table: `ENABLE ROW LEVEL SECURITY` **and** `FORCE ROW LEVEL SECURITY`
  (verified live: `relrowsecurity = t AND relforcerowsecurity = t` on all 11 tables).
- Representative policy (identical shape on each table):
```sql
CREATE POLICY tenant_isolation ON decisions
  USING     (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
```
- Fails closed: no context → `current_setting(..., true)` is NULL → zero rows visible, zero rows
  insertable. `tenants` itself is self-scoped (`id = current tenant`).

## Runtime vs migration roles
- Runtime: role **`xaviour_app`** — LOGIN, `NOBYPASSRLS NOSUPERUSER`, not the table owner; granted
  only DML on the product tables. All product AND vault queries run as this role
  (the Phase 1 `PgGoogleAccountStore` was rewired through the same boundary).
- Migrations/bootstrap/importer: the local admin connection, a completely separate explicit path
  (`scripts/db-migrate-local.mjs`, `scripts/import-cache-local.mjs`) that never serves requests.
- No broad service role exists; future workers must enter through `withTenantTransaction`
  with an explicit tenant/account context exactly like API requests.

## Connection-pool safety
Context is set with `set_config(..., is_local => true)` inside an explicit transaction — it cannot
survive COMMIT or ROLLBACK. Tests force a **single-connection pool**: A's transaction, then B on
the same physical connection (B sees zero A rows), then a bare query with no transaction (zero
tenant rows); a thrown transaction (ROLLBACK path) also leaves no residue.

## Durable data classification (from the actual `.xaviour-cache` inspection)
| Source | Classification | Disposition |
|---|---|---|
| `index.json` (msg header metadata) | DURABLE MINIMAL | `message_refs` + `sync_state` |
| `decision-ledger.json` | DURABLE MINIMAL | `decisions` |
| `action-audit.json` | DURABLE MINIMAL | `action_audit` |
| `preferences.json` | DURABLE MINIMAL | `learned_rules` |
| `sender-profiles.json` | DURABLE MINIMAL | `sender_profiles` (+ meta) |
| `pending-decisions.json` | DURABLE MINIMAL | `pending_decisions` |
| `actionable-states.json` | DURABLE MINIMAL | `actionable_states` |
| `tidy-batches.json`, `prepared-batches.json` | EPHEMERAL SERVER | short-lived operational; stays a dev JSON cache |
| build caches (`.next*`) | DEVICE ONLY | untouched |
| refresh tokens / client secrets / KEK | NEVER-MODEL-BOUND | vault/1Password only — never in product state |
Raw email bodies exist in **no** cache file (verified) and no product table stores them; message
state is Google object IDs + derived metadata. `.xaviour-cache` is now classified as a
development/import-source cache, not authoritative state.

## JSON migration rules
`scripts/import-cache-local.mjs`: dev-only; refuses any DB other than `xaviour_local`
(hard exit, test-proven for `xaviour_dev`/`xaviour_prod`); `--dry-run` rolls back everything
(test-proven zero rows); idempotent upserts on natural keys (run-twice test); binds imported rows
to an explicitly selected tenant/user/account and refuses an account not owned by them;
reports counts only — no subjects, senders, or contents in output (test-proven); source files
opened read-only and verified byte-identical after runs (sha256 test).

## Audit redaction
All ledger/audit/pending writes pass through `redactForPersistence`
(`server/state/redaction.ts`) inside the Postgres repositories — there is no unredacted path:
- credential-shaped VALUES (Google refresh/access tokens, GOCSPX client secrets, Anthropic keys,
  AWS key ids, JWTs) → the whole write is **rejected** (RedactionError; a secret in an audit
  payload must surface as a bug);
- forbidden KEYS (refresh_token, client_secret, body/bodyText/mime, kek, …) → dropped;
- strings above 600 chars (raw bodies, full prompts, complete AI outputs) → truncated to
  metadata size with an explicit marker;
- allowed metadata passes through unchanged (test-proven all four behaviours).

## Pseudonym-map isolation
`server/pseudo/runRegistry.ts` replaces process-global pseudonymizer semantics: each reasoning
run gets its own `Pseudonymizer` registered under `(tenantId, userId, runId)`; rehydration goes
through `rehydrateForRun(user, runId, text)` with ownership checks. Proven: concurrent A/B runs
cannot resolve each other's placeholders (even identical token names); unknown tokens (PERSON_99)
never resolve; run-1 tokens do not rehydrate in run-2; identical placeholder names in different
tenants resolve only inside their own run; destroyed/foreign runs rehydrate nothing. Mappings are
memory-only with a TTL sweep — never persisted.

## Test evidence
- `server/db/rls.test.ts` — 12 tests against live Postgres as `xaviour_app`: per-tenant
  SELECT/UPDATE/DELETE/INSERT isolation, WITH CHECK spoof-insert rejection, composite-FK
  cross-tenant attachment rejection, no-context fails closed, malformed-context rejection,
  single-connection pool reuse + rollback context clearing, repository-level isolation for
  ledger/audit/rules/pending, tenant-safe google-account lookups.
- `server/pseudo/runRegistry.test.ts` — 5 tests (above).
- `server/state/redaction.test.ts` — 5 tests (above).
- `server/state/importer.test.ts` — 5 tests (dry-run, idempotency, DB refusal, output hygiene,
  source integrity).
- Phase 1 regression: OAuth (15), vault incl. reconnect (17), broker (6) re-run green after the
  vault store was rewired through the RLS boundary.
Run: `pnpm test` (all suites), or individually `pnpm test:rls|pseudoruns|redaction|importer`.
