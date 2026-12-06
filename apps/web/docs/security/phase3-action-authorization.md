# Phase 3 Security Evidence — Typed Action Authorization
Date: 2026-08-24 · Scope: local development build (`apps/web` + local PostgreSQL `xaviour_local`).
Only implemented controls are documented. No AWS or GCP controls are claimed. Phases 1 and 2 are
unchanged and re-verified at the end of this phase.

## Typed action vocabulary
`server/actions/types.ts` defines one closed discriminated vocabulary; nothing outside it can be
executed. Every action has a zod schema declared `.strict()`, so an unknown action name, a missing
required field, or an **injected extra key** (`bcc`, `accountId`, `tenantId`, `confirmed`) is a parse
error before policy or Google code runs. `parseAction()` is the single door into the vocabulary and
is used for browser payloads and for anything derived from model output alike.

Two structural absences are the point: there is **no permanent-deletion action** (no contract, no
adapter case, no Gmail `DELETE` call anywhere in the tree), and **no `bcc` field** on `CREATE_DRAFT`,
so a hidden recipient cannot be expressed at all.

`UNARCHIVE_MESSAGE` exists solely as `ARCHIVE_MESSAGE`'s exact inverse (INBOX back on, Xaviour label
off) — the same scope and reversible family, added because a half-undo that only removed the label
would have left mail out of the inbox.

## Policy table (data, not conditionals)
`server/actions/policy.ts` holds `ACTION_POLICY`, one row per action: disposition, reversibility,
phase-executability, required capability, consequential flag, Google scope and user benefit.
`evaluatePolicy()` is a pure function over that table.

**What the evaluator cannot see: AI confidence.** There is no parameter through which a model score
could influence prohibition, capability, confirmation, ownership, staleness or idempotency. A model
can only affect *which* proposal exists, never whether it may run.

Evaluation order is fail-closed and non-reopening: prohibited → not-executable-in-phase → account
health → capability → confirmation. Outcomes: `AUTOMATIC`, `ALLOWED_BY_POLICY`, `ALLOWED_BY_RULE`,
`CONFIRMATION_REQUIRED`, `PROHIBITED`, `NOT_EXECUTABLE_IN_PHASE`, `MISSING_CAPABILITY`,
`INVALID_ACCOUNT`, `INVALID_RESOURCE`, `STALE_RESOURCE`, `DUPLICATE`, `ALREADY_EXECUTED`.

## Action matrix (feeds the CASA endpoint → scope → benefit evidence)

| Action | Google scope | Disposition | Reversible | Phase 3 executable | User benefit |
|---|---|---|---|---|---|
| READ_MESSAGE | gmail.modify | Automatic | n/a | yes | Read the mail Xaviour is reasoning about |
| SEARCH_MESSAGES | gmail.modify | Automatic | n/a | yes | Find the messages behind a question or commitment |
| APPLY_LABEL | gmail.modify | Policy-controlled | yes | yes | File mail under a reversible Xaviour label |
| REMOVE_LABEL | gmail.modify | Policy-controlled | yes | yes | Take a Xaviour label back off |
| ARCHIVE_MESSAGE | gmail.modify | Policy-controlled | yes | yes | Clear settled mail from the inbox, never deleting |
| UNARCHIVE_MESSAGE | gmail.modify | Policy-controlled | yes | yes | Undo an archive exactly |
| MARK_READ / MARK_UNREAD | gmail.modify | Policy-controlled | yes | yes | Quiet handled mail / re-surface something |
| CREATE_DRAFT | gmail.modify | Proposable | yes | yes | Prepare a reply the user reviews; nothing is sent |
| SEND_EMAIL | gmail.modify | Confirmation required | no | **no (Phase 7)** | Send the reply the user approved |
| TRASH_MESSAGE | gmail.modify | Confirmation or explicit rule | yes | **no (Phase 7)** | Move to Trash, recoverable |
| RESTORE_MESSAGE | gmail.modify | Policy-controlled | yes | **no (Phase 7)** | Bring a trashed message back |
| READ_CALENDAR | calendar.events | Automatic | n/a | yes | Show real commitments beside the mail |
| CHECK_FREE_BUSY | calendar.events.freebusy *(not requested)* | Automatic | n/a | **no (Phase 7)** | Answer scheduling questions without event detail |
| CREATE_CALENDAR_EVENT | calendar.events | Confirmation required | yes (cancel; not yet recorded) | **yes (Phase 3A)** | Put the meeting the user confirmed in the calendar; Google invites the attendees (`events.insert`, `sendUpdates=all`) |
| UPDATE / CANCEL_CALENDAR_EVENT | calendar.events | Confirmation required | yes | **no (Phase 7)** | Keep the calendar in step with agreed decisions |
| **Permanent deletion** | — | **Prohibited** | — | **no contract exists** | — |

Scopes marked *(not requested)* are the future requirement of a dormant action, recorded so the
matrix stays honest; the OAuth request (Phases 2–3A, 2026-09-01) carries only `gmail.modify` and
`calendar.events`. Flipping CHECK_FREE_BUSY to executable is a Phase 7 decision that must re-add
its scope deliberately.

**CREATE_CALENDAR_EVENT (Phase 3A) path:** Ask Xaviour parses "schedule a meeting with X tomorrow
at 10" deterministically ([ask/schedule.ts](../../server/ask/schedule.ts)) into typed params and
records a PROPOSAL through the engine — nothing reaches Google. The card shows title, window and
attendees; the user's tap records a single-use confirmation and executes through the same
pipeline as every other action ([calendarAdapter.ts](../../server/actions/calendarAdapter.ts)).
The Google event id is the proposal id, so one proposal can only ever create one event: a retry
after an unknown outcome reads the event back instead of inserting again. The ledger stores the
event id and attendee COUNT, never attendee addresses.

## AI / model boundary
Unchanged from Phase 1–2 and now enforced structurally at the action layer too:
model → descriptive semantics (zod-validated, closed enums) → deterministic policy → typed action →
closed adapter. The model gets no OAuth token, no Google client, no generic HTTP tool, no database
handle and no execution tool; no model tools were added in this phase. `performGmailAction` has a
fixed `switch` with hand-written call shapes — there is deliberately no
`gmail.users.messages.modify(paramsFromModel)` entry point anywhere.

## Trusted execution context
Every execution re-derives its own authority server-side (`server/actions/engine.ts`):
1. proposal re-loaded under RLS **and** user scope (a guessed foreign id resolves to null);
2. expiry/status checked;
3. Google account re-resolved through the vault (`requireOwnedAccount`) — proves ownership;
4. account health checked (revoked / reconnect-required accounts never act);
5. capabilities read from the **persisted granted scopes**, not from a request;
6. confirmation looked up as a durable row (never a payload boolean);
7. `evaluatePolicy` — deterministic;
8. idempotency reserved;
9. confirmation consumed, tied to that execution;
10. Google context **rebuilt from the owned account** — a caller-supplied context is never trusted;
11. external-start committed, Google called, durable completion.

Nothing in a browser or model payload can name a tenant, user, account or confirmation.

## Confirmation lifecycle
`action_confirmations` rows are pinned to one tenant, one user, one proposal and one action type,
carry an expiry, and are **single-use**: consumption is a conditional `UPDATE … WHERE consumed_at IS
NULL AND expires_at > now()`, so a replayed or concurrent attempt finds zero rows and is refused. A
partial unique index allows at most one live confirmation per proposal.

## Idempotency and the external-side-effect state machine
A Postgres transaction cannot commit atomically with Google, so the uncertainty is modelled
explicitly rather than hidden:

```
RESERVED ──commit──► EXTERNAL_STARTED ──commit──► Google call
                                   │
      ┌────────────────────────────┼─────────────────────────────┐
      ▼                            ▼                             ▼
  SUCCEEDED                FAILED_RETRYABLE            UNKNOWN_NEEDS_RECONCILE
 (result stored)      (no external effect; re-claimable)   (never blindly repeated)
                              FAILED_FINAL — no silent replay
```

The unique index `(tenant_id, user_id, google_account_id, proposal_id, action_type,
idempotency_key)` — every scoping column `NOT NULL`, so no NULL-distinctness hole, and
proposal-scoped so a reservation can never be matched against a different proposal — is the arbiter. `reserveExecution`
returns `reserved` / `already_executed` (prior result replayed, no call) / `duplicate_in_flight` /
`needs_reconcile` / `failed_final`. The adapter calls `onMutationStart()` immediately before the
first state-changing call, which is how the engine distinguishes "failed before touching Google"
(retryable) from "outcome unknown" (reconcile). For the reversible label/archive family,
reconciliation can inspect live Gmail state; the same machine is what will make SEND_EMAIL safe in
Phase 7.

## Synchronous security state vs write-behind derived state
Phase 2 documented that derived UI/classification state uses a serialized write-behind queue and can
lose a final unflushed save. **That mechanism is not used for anything in this phase.** Proposals,
confirmations, confirmation consumption, idempotency reservations, execution-state transitions and
execution results are written by `server/actions/repository.ts`, each inside its own committed
tenant transaction, before the caller proceeds. Derived state (snapshots, classifications, sender
profiles) keeps the Phase 2 write-behind behaviour, which is harmless because it is recomputable.

## Tenant / RLS boundary
`action_proposals`, `action_confirmations` and `action_executions` (migration
`db/migrations/0004_action_engine.sql`) have RLS **enabled and forced**, the same
`tenant_id = current_setting('app.tenant_id', true)` policy with `WITH CHECK`, and composite foreign
keys — `(tenant_id, google_account_id) → google_accounts(tenant_id, id)`,
`(tenant_id, proposal_id) → action_proposals(tenant_id, id)`,
`(tenant_id, confirmation_id) → action_confirmations(tenant_id, id)` — so a proposal, confirmation or
execution can never straddle two tenants even if application code is wrong. All access goes through
the Phase 2 `withTenantTransaction`; no second database path was introduced. The runtime role
`xaviour_app` remains `NOBYPASSRLS` and is granted **no DELETE** on the action tables: the action
history is append/transition-only.

## Prompt-injection controls at the action layer
- Email content can propose semantics, never an action name: `parseAction` rejects unknown types and
  any extra key.
- Recipients come only from trusted thread headers (`draftRecipients.ts`); an address that appears
  only in a body cannot be addressed, and a rejected address refuses the whole draft rather than
  being quietly dropped.
- Header values are CRLF-stripped when the RFC 822 message is built, so a newline in a subject
  cannot forge a `Bcc:` header.
- Labels are constrained to the `Xaviour/` namespace, so no injected string can reach `INBOX`,
  `IMPORTANT` or an arbitrary user label.
- Account selection is server-side; an `accountId` in a payload is a schema violation.
- Confirmation cannot be asserted by a payload; only a durable row counts.
- Pseudonym rehydration remains per (tenant, user, run) — an unknown `PERSON_99` resolves to nothing.

## Draft-recipient validation (CREATE_DRAFT)
Deterministic checks before any Gmail call: thread exists **in this account's mailbox**; the reply
target belongs to that thread; every `to`/`cc` address is a participant from trusted headers or the
account itself; malformed addresses refuse the draft; no `bcc` field exists; the built message
carries `In-Reply-To`/`References` from the real thread. A draft is not a send: `SEND_EMAIL` remains
non-executable, so nothing leaves the mailbox in this phase.

## Audit structure and redaction
The proposal + execution rows are the action ledger: tenant/user, Google account reference, proposal
id, typed action, resource references, deterministic evidence, AI-used flag and model/confidence
when relevant, policy outcome, confirmation requirement and the consumed confirmation id,
idempotency key, execution state, Google resource reference, error classification, reversal linkage
(`reversal_of` / `reversed_by`) and timestamps. Everything written passes the Phase 2
`redactForPersistence` boundary: credential-shaped values reject the write, forbidden keys are
dropped, oversized strings are truncated. Recipient addresses are never stored — only counts — and
`error_class` is a short classification token, never provider text or a stack trace.

## Adversarial review and what it changed
Three independent reviewers attacked the implementation before sign-off (authorization bypass,
idempotency/durability races, injection/leakage). They refuted the initial claims, and every finding
below was fixed and is now covered by a test:

| Finding | Fix |
|---|---|
| A Gmail write still reachable over HTTP that never touched the engine (`tidyExecuteBatch`/`tidyUndoBatch`, process-global batch file, no user on undo) | Those dispatcher cases removed — the engine is now the only HTTP-reachable Gmail writer |
| A client-chosen `idempotencyKey` shared the engine's own key namespace, letting a caller pre-empt an `undo:<id>` slot (making an archive permanently un-undoable while the API reported success) or hijack another proposal's `p:<id>` slot | Client keys are namespaced server-side as `p:<proposalId>:c:<key>`; engine slots are unreachable |
| A fresh key let ONE proposal drive unbounded executions, re-doing work the user had undone | A won reservation against an already-executed proposal is closed out and refused `ALREADY_EXECUTED`; same-key retries still replay the prior result |
| The idempotency key was not scoped to its proposal, allowing reservation/audit forgery across proposals | `proposal_id` added to the unique index and the reservation lookup (migration 0006) |
| A confirmation was never checked against the action actually executed (latent for Phase 7, and the undo path is exactly where types diverge) | Policy requires `confirmation.actionType === action.type`, and consumption carries the expected type as a SQL predicate |
| `ensureLabel` can CREATE a label at Google, but ran *before* the mutation boundary — an unknown outcome was misreported as "never reached Google" and retried | `onMutationStart()` now precedes `ensureLabel` in every branch |
| `completeExecution` had no state precondition, so a settled row could be overwritten | Transition guarded to `state IN ('RESERVED','EXTERNAL_STARTED')`; a terminal row keeps its first outcome |
| **Attacker-authored `Cc:` headers became trusted recipients** — the sender of an inbound message controls its To/Cc, so an attacker could Cc themselves and become "a thread participant" | Participants are derived asymmetrically: an inbound message contributes only its `From`; To/Cc are trusted only from messages the user themselves authored |
| Untrusted mail containing a literal `PERSON_4` could be echoed by the model and rehydrated into an unrelated contact's real name | `scrubText` neutralizes placeholder shapes arriving in source content before minting its own |
| `RedactionError` escaped `propose()` as a 500 | Caught and returned as a clean `invalid_params` refusal |
| Execution rebuilt the action straight from `proposal.params`, so whatever survived redaction/truncation reached the adapter | Stored params are re-parsed through the closed vocabulary at execute time |

The last item exposed a real correctness bug: redaction (correctly) refuses to persist a draft body,
so `CREATE_DRAFT` had been reaching the adapter with no body. Raw bodies are EPHEMERAL SERVER in the
Phase 2 classification, so the body now lives in an in-memory store scoped to (tenant, user,
proposal) with the proposal's TTL, while the durable proposal keeps only its length and SHA-256
hash. If the process restarts between propose and execute the body is gone and the execution is
refused with "content expired" — never silently drafted empty.

## Test evidence
**283 tests across 25 suites, 0 failures**; `tsc --noEmit` clean; `next build` succeeds.
Phase 3 suites (all against real local Postgres and a fake Google whose mailbox is keyed by access
token, so account binding is genuinely enforced rather than asserted):

| Suite | Tests | Covers |
|---|---|---|
| `vocabulary.test.ts` | 29 | unknown/prohibited actions, `.strict()` rejection, missing fields, label namespace, capability gating, revoked/reconnect accounts, all six disabled consequential ops, no-permanent-delete proof, policy completeness, AI confidence cannot sway policy |
| `isolation.test.ts` | 10 | cross-tenant and same-tenant-different-user proposal/confirmation/account abuse, cross-tenant FK rejection, guessed ids under RLS, no-context fails closed, resource binding |
| `confirmation.test.ts` | 15 | pinning to one proposal/user/action, expiry, single-use, concurrent consumption, live-uniqueness index, idempotent confirm |
| `idempotency.test.ts` | 11 | one external call per key, 5-way concurrent duplicates, already-executed refusal, key namespacing attack, retryable re-claim, `FAILED_FINAL` no-replay, crash-after-external-start reconcile, unknown-outcome classification, synchronous durability, unique index |
| `gmailActions.test.ts` | 12 | apply/remove/archive/read-state, idempotent skips, stale preconditions, mixed batches, undo restoring exact prior state, draft happy path, thread/reply ownership |
| `injection.test.ts` | 26 | the adversarial corpus: send/forward/delete instructions, account substitution, fake tool blocks, confirmation injection, placeholder abuse, CRLF header injection, label escape |
| `audit.test.ts` | 11 | required metadata, AI provenance, redaction rejection, forbidden keys, no raw bodies, no recipient PII in executions, undo linkage, error classification, append-only grants |

Phase 1 (OAuth/vault/broker, 38) and Phase 2 (RLS/pseudonym/redaction/importer, 27) suites re-run
green after the action layer landed.

## Known limitations
- **Reply-all is deliberately strict.** An address a third party CC'd is not addressable until the
  user has written to it themselves. This closes the header-injection exfiltration path at the cost
  of some legitimate reply-all cases; revisit with an explicit user-confirmation step in Phase 7.
- **Recipient addresses live in the short-lived proposal row** (they are the operational parameters
  of the action) for its 30-minute TTL. The permanent execution ledger stores counts only.
- **The operator batch path** (`tidy.executeBatch`/`undoBatch`) still writes Gmail directly in
  `server/pipeline/tidy.ts`. It has no HTTP surface any more, but it must be moved onto the engine
  before it is used again.
- Reconciliation of an `UNKNOWN_NEEDS_RECONCILE` execution is manual in this phase: the state is
  recorded and blocks blind retries, but no automated reconciler runs yet (Phase 6 worker).
