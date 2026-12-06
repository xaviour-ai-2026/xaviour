# Xaviour Agent Architecture v1 — Part 1: domain and action path

Status: approved in principle 2026-10-01, amended the same day (amendments A1–A5 below). No migrations and no production change accompany this document.
Part 2 (intelligence, operations, scenario, Phase 2 contract): `ARCHITECTURE-v1-part2-intelligence-and-operations.md`.

## How to read this document

Every statement belongs to one of three categories, marked inline. They are never mixed in one sentence.

| Mark | Meaning | Source |
|---|---|---|
| **[CODE]** | Behaviour I read in the repository | Files under `apps/web/`, `packages/core/` and `docs/contracts/`. First read on `feat/tidy-v3`, then every cited claim re-checked on `main` at `596cd63` (validation report in Part 2). One claim did not hold on `main` and is corrected in section 7. |
| **[HANDOVER]** | Production facts given to me, not independently checked | Your message of 2026-10-01 and `HANDOVER.md`. AWS was not queried. |
| **[vNEXT]** | Proposal | This document. Nothing marked [vNEXT] exists. |

**Production baseline [HANDOVER]:** td50 is live, feedback release commit `2183cc5`. `main` records itself as synced to production at `2183cc5` **[CODE]** (commit `596cd63`). Handover-confirmed, not AWS-verified.

**Decisions already made (yours, 2026-10-01):**

1. One Orchestrator coordinating capability contracts. Post, Relay, Chrono, Scribe and Circle are user-facing presences, not five running agent loops.
2. A Situation persists references, normalized metadata and short derived facts. No durable raw bodies. The evidence abstraction leaves room for encrypted expiring excerpts later.
3. The slice lives in `vnext/` on a new branch from `main`, with no production wiring.
4. Specialists never mutate anything external. The existing Executor is the only side-effect boundary.
5. Guardian is a policy system with optional verifier inference. Deterministic checks are authoritative.
6. Correlation must be reversible.
7. The interface never says "nothing needs you" when a source could not be checked.

**Amendments (yours, 2026-10-01, after review):**

- **A1 Freshness fails closed.** For a consequential external mutation, an unverifiable source blocks execution with reason `SOURCE_NOT_FRESH`. Human approval does not substitute for provider freshness (sections 10, 21, invariant I18).
- **A2 Pseudonym is not identity.** `partyId` is the canonical identity; pseudonym tokens exist only inside one model context pack (Part 2, section 15, invariant I19).
- **A3 Human origin is derived by the server.** Clients submit a decision, never an origin or authority claim (sections 12, 22, invariant I17).
- **A4 Four more Phase 2 tests** (26–29).
- **A5 `[CODE]` claims validated on `main`** (report in Part 2).

---

## 1. Product and system boundary

**[vNEXT]** Xaviour vNext is a pipeline that turns provider events into a small number of Situations, prepares work on them, and executes only what policy and the user allow.

```mermaid
flowchart LR
  C[Connectors] --> E[Event log]
  E --> K[Correlator]
  K --> S[(Situation store)]
  S --> O[Orchestrator]
  O --> X[Capability contributions]
  X --> P[Proposal]
  P --> G{Guardian}
  G -->|REQUIRE_USER| H[Human decision]
  G -->|PASS within authority| EX[Executor]
  G -->|REPLAN| O
  G -->|BLOCK| S
  H --> EX
  EX --> V[Writeback verification]
  V --> R[Receipt]
  R --> L[Learning]
  L --> S
```

| Inside the system | Outside the system |
|---|---|
| Ingesting events from connected sources | Being a mail, chat or calendar client |
| Correlating events into Situations | Storing raw message or chat bodies |
| Deriving facts, asks, commitments, deadlines | Sending, posting, booking or deleting without the policy path |
| Preparing proposals with evidence | Deciding its own authority |
| Policy and verification before any action | Any provider semantics leaking into the domain model |
| Executing through the existing engine, verifying, recording | Business logic in web, iOS or voice clients |

**[CODE]** Today the boundary is narrower: one Next.js app, Gmail and Google Calendar only, a snapshot built on request and held in process memory (`server/pipeline/store.ts`: "runs the sync pipeline on demand… holds the snapshot in memory").

---

## 2. Situation domain model

**[vNEXT]** A Situation is one real-world open loop for one user. It is an aggregate whose content is *derived from its active evidence links*. That single rule is what makes merges and splits recoverable (section 4).

### 2.1 Shape

```
Situation
  id, tenantId, userId                 owner; tenant on every row
  version                              optimistic concurrency, +1 on every write
  contextVersion                       +1 only on MATERIAL change (section 11.3)
  title                                short derived label, e.g. "Banca March: data residency response"
  kind                                 reply_owed | decision | my_commitment | waiting_on_other | time_sensitive | awareness
  state, stateCause                    section 2.4; cause is always an event id
  links[]                              EvidenceLink: which events belong here, and why (section 4)
  parties[]                            ParticipantRef: party id, role in this situation, relationship class
  boundary                             internal | external | mixed | unknown  (computed, section 18)
  accountRef?                          org/customer party this concerns
  facts[]                              DerivedFact, each citing evidence
  asks[]                               Ask (section 2.2)
  commitments[]                        Commitment (section 2.2)
  deadlines[]                          Deadline: at, basis (stated | inferred | none), evidence
  assessment                           urgency, importance, risk, confidence — four separate values (section 2.3)
  proposals[]                          versioned (section 11)
  contributions[]                      which capability produced what, for presence attribution
  freshness                            per-source lease snapshot (section 21)
  lineage                              mergedFrom[], mergedInto?, splitFrom?
  createdAt, updatedAt, resolvedAt?, resolution?
```

```
EvidenceRef                            a pointer, never content
  id, eventId
  provider: connector, connectorAccountId, objectId, containerId, revision
  kind                                 message | chat_message | calendar_event | file | sent_by_user | execution
  originClass                          internal_only | shared_external | unknown   (section 18)
  locator?                             which part was used (e.g. paragraph index + hash), so a fact can be re-checked
  content: { mode: "ref_only" }        v1. Reserved: { mode: "excerpt", cipherRef, expiresAt } — unused, no storage built

DerivedFact
  id, text (hard cap, short), type     e.g. deadline, amount, status, decision, availability
  evidence[]                           one or more EvidenceRef ids — REQUIRED
  derivedBy                            capability id + version, model class or "deterministic"
  confidence, derivedAt, supersededBy?
```

**Why the excerpt slot is safe to reserve:** capabilities and clients read evidence only through one function, `resolveEvidence(ref)`, which today re-fetches from the provider and later could read an excerpt. Nothing else in the model knows which mode is in use.

**Data classification (decided 2026-10-01): `DerivedFact = restricted derived metadata`.**

| Rule | How it is held |
|---|---|
| Prefer typed values over prose | A fact carries an optional typed value (`date`, `percent`, `place`, more later) beside its label |
| Free text at most 160 characters | Longer model output is refused, not truncated |
| No durable raw message or chat body; no verbatim paragraph or excerpt | A label may not share a run of 40 or more characters with the source; a reading that fails is refused whole |
| No credentials, secrets, tokens or payment-sensitive data | Pattern checks on every label and value before storage. **[CODE]** the persistence boundary additionally refuses credential-shaped values (`server/state/redaction.ts`) |
| Provenance and evidence mandatory | An item without a source event, tenant and named deriver is refused by the store |
| Tenant-scoped, under existing persistence controls | Tenant on every item; Phase 3 tables use the same forced row security as today |
| Same retention lifecycle as the Situation | Purging a Situation deletes its derived items |
| User-correctable | The user can retract a fact; it stops being used and prepared work is retired |
| Inferred facts may add caution, never loosen policy | No policy input reads a fact to widen what is allowed (section 9) |

Remaining honest limit: a label of up to 160 characters is still a place where a model could put a short piece of content. The rules bound it; typed values are the way to shrink it further.

### 2.2 Asks and commitments

These are first-class because they are what the user actually owes or is owed. They are owned by evidence, not by the Situation, so regrouping never loses one.

```
Ask                                    someone wants something
  id, from (party), to (party or "user"), what (short), evidence[]
  dueAt?, dueBasis (stated | inferred | none)
  status                               open | partially_answered | suggested_answered | answered_by_user | answered_by_other | withdrawn | expired
  answeredBy? (evidence), answeredPart? (short)

Commitment                             someone promised something
  id, owner (party or "user"), counterpart, what (short), evidence[]
  dueAt?, dueBasis
  status                               open | suggested_fulfilled | fulfilled | at_risk | overdue | released
  fulfilledBy? (evidence)
```

**Closing rule (Phase 2.5).** A model reading someone else's message as "this settles it" produces `suggested_answered` or `suggested_fulfilled`, never a closed item. The Situation stays in front of the user with two choices: confirm it is resolved, or say it is still open. An item closes without asking only on deterministic evidence that the user replied: their own message in the conversation, or a verified send recorded for that item.

**[CODE]** Existing logic to adapt: `replyDisposition.ts` decides reply_needed / waiting / no_reply_needed / uncertain and "never invents" a time window; `WaitingItem` carries a direction (`owed_to_you` | `you_owe`); `actionables.ts` never merges two notices when the resource token differs ("doubt = separate").

### 2.3 Confidence, urgency, importance, risk

Four values, never multiplied into one score.

| Value | Question it answers | Derived from | Drives |
|---|---|---|---|
| Urgency | When does this go bad? | Deadlines and their basis, ask age, meeting times | Ordering and timing of surfacing |
| Importance | How much does it matter to this user? | Relationship class, confirmed preferences, account | Whether it surfaces at all |
| Risk | How bad is acting wrongly? | Recipient class, reversibility, sensitivity of cited evidence | Approval requirement and verifier use |
| Confidence | How sure is Xaviour of its own reading? | Per element: link, ask, fact, proposal | Whether anything may happen without the user |

Rules:

- Low confidence never becomes silence about an important item. It becomes "Xaviour is not sure about this" on the item.
- Low confidence never permits automatic action, whatever the authority level.
- High urgency does not lower the approval requirement. Risk decides that.
- **[CODE]** The existing policy evaluator already has no parameter for model confidence (`policy.ts`: "There is no parameter through which a model score can influence prohibition, capability, confirmation…"). vNext keeps that.

### 2.4 State machine

```mermaid
stateDiagram-v2
  [*] --> forming
  forming --> watching: open loop, nothing for the user now
  forming --> prepared: proposal ready, low attention
  forming --> needs_user: judgment required
  watching --> needs_user: deadline nears, ask arrives, promise slips
  watching --> resolved: fulfilled or resolved elsewhere
  prepared --> needs_user: risk or importance rises
  prepared --> resolved: handled within delegated authority
  needs_user --> deferred: user says later
  deferred --> needs_user: defer time reached or material change
  needs_user --> acting: user approves a proposal version
  acting --> verifying: executor reports success
  acting --> needs_user: executor refused, or outcome unknown
  verifying --> resolved: writeback confirmed
  verifying --> needs_user: writeback not found
  needs_user --> resolved: dismissed, or resolved elsewhere
  resolved --> needs_user: reopened by a new linked event
  forming --> merged: absorbed into another Situation
  watching --> merged
  needs_user --> merged
```

- Only the Orchestrator changes state. Each transition records its cause (an event id) and the Situation `version` it was applied to.
- `merged` keeps the record as a tombstone pointing at the survivor (needed to unmerge).
- Freshness is **not** a state. A Situation can be `watching` and unverifiable at the same time; section 21 covers how that is shown.
- `resolved` carries a resolution: `by_user_action`, `resolved_elsewhere`, `fulfilled`, `expired`, `dismissed`.

---

## 3. Event model

**[vNEXT]** Everything that happens is an event in one append-only log per tenant: provider changes, user decisions, executions, lease changes.

```
Event
  id, tenantId, userId
  source                               gmail | google_calendar | teams | slack | outlook | user | system | executor
  connectorAccountId?
  type                                 message.received | message.sent | message.state_changed | calendar.created
                                       | calendar.updated | calendar.cancelled | file.referenced | user.decision
                                       | user.feedback | execution.completed | lease.renewed | lease.expired
                                       | connector.degraded | connector.reauth_required
  providerRef                          objectId, containerId, revision
  dedupeKey                            hash(source, connectorAccountId, objectId, revision or change type)
  occurredAt                           provider's time (used for the timeline)
  observedAt                           when Xaviour saw it (used for ordering and freshness)
  meta                                 normalized, provider-neutral: participants as raw identities, title/subject,
                                       reply references, attachment NAMES, link targets, flags
  trust                                "provider_content_untrusted" on anything authored outside Xaviour
```

- **No body in the event.** Bodies are fetched into worker memory when a capability needs them, pseudonymized, used, and dropped. **[CODE]** This matches today's posture: `message_refs` stores ids and headers only, draft bodies are "EPHEMERAL SERVER" with only hash and length persisted (`engine.ts`), and the pseudonymizer sits in front of every model call (`pseudonymizer.ts`).
- **Duplicates:** a second event with the same `dedupeKey` is dropped at the door.
- **Order:** consumers must tolerate out-of-order arrival. `occurredAt` orders the story; processing is serialized per user (section 4.6).
- **Connectors translate, nothing else.** Thread ids, history ids, labels and Graph change tokens stay inside the connector and `providerRef`. The domain sees `containerId` and normalized `meta`.
- **[CODE]** The Gmail indexer already keeps a resumable cursor and history anchor (`indexer.ts`, `sync_state.history_id`). It is the natural first event source, wrapped rather than rewritten.

---

## 4. Situation correlation strategy

**[vNEXT]** Correlation decides which Situation an event belongs to. It is the highest-risk component, so it is deterministic first, conservative, and every decision is a stored, reversible record.

### 4.1 Link records

```
EvidenceLink
  id, situationId, eventId
  tier                                 T1 | T2 | T3 | user
  basis[]                              which keys matched, e.g. same_container, reply_reference, shared_token:INV-2291
  confidence
  createdBy                            correlator@version | user
  status                               active | retracted
  retractedBy?, retractedAt?, reason?
```

Facts, asks, commitments and deadlines each cite the events they came from. A Situation's content is the union of what its **active** links support. Move a link, and its dependents move with it by recomputation, not by hand-editing.

### 4.2 Tiers

| Tier | Keys | Action |
|---|---|---|
| T0 | Same `dedupeKey` | Drop (duplicate delivery) |
| T1 hard | Same provider container; explicit reply reference; calendar event id matching an invite; an object id already cited in the Situation; our own executed action echoing back | Link automatically |
| T2 strong | Shared reference token (booking, invoice, ticket); same account party plus overlapping participants plus a time window | Link automatically only with two independent keys, or one key plus participant overlap |
| T3 candidate | Topic and people similarity, scored by rules and optionally a small model | Never linked silently below a high threshold. Otherwise create a new Situation with a soft `relatedTo` edge |

**[CODE]** T2 has a tested precedent: `reconcile.ts` scores thread match +3, shared reference token +3, conflicting token −2, and only a clear score supersedes ("Doubt keeps the original decision").

### 4.3 Bias and why it is safe

When unsure, do not merge. A duplicate Situation is visible and cheap to fix; a wrong merge buries context. Two protections make merges safe even when they are wrong:

1. A merge never removes an Ask or a Commitment. Two asks from two people in one Situation both remain open and both surface.
2. Every merge is a record that can be replayed backwards (4.4).

### 4.4 Merge and unmerge

```
MergeRecord: id, survivorId, absorbedId, movedLinkIds[], by (correlator@version | user), reason, at, undoneAt?
```

- Merge: links move to the survivor; the absorbed Situation becomes a `merged` tombstone; survivor content is recomputed; `contextVersion` rises.
- Unmerge: the moved links return; the tombstone is revived; events that arrived after the merge are re-run through the correlator against both Situations.
- Proposals built before a merge or unmerge are stale (section 11.3).

### 4.5 Split

- The user (or a newer correlator in shadow review) says "this does not belong here". The link is retracted, and the event forms a new Situation or joins another.
- A **cannot-link constraint** `(containerId, situationId)` is stored so the correlator does not undo the user's correction on the next event.
- Executions and receipts stay with the Situation where they were approved. They cite event ids, so they stay truthful after a split.

### 4.6 Races

All writes for one user go through one ordered lane (a per-user queue partition or a per-user lock). Two events for the same user are never correlated concurrently. Writes use the Situation `version`; a stale write is retried against fresh state, never forced.

---

## 5. Orchestrator responsibilities

**[vNEXT]** The Orchestrator is ordinary code: a state machine that runs one bounded *turn* per trigger. It contains no free-form model loop.

Triggers: a new linked event, a timer (deadline, defer time, lease expiry), or a user action.

```mermaid
sequenceDiagram
  participant T as Trigger
  participant O as Orchestrator
  participant A as Context assembler
  participant C as Capabilities
  participant G as Guardian
  participant S as Situation store
  T->>O: event linked / timer / user action
  O->>S: load Situation (version n)
  O->>O: choose capabilities from a routing table
  O->>A: assemble bounded, pseudonymized context
  A-->>O: context pack
  O->>C: invoke (pure function calls, in parallel where independent)
  C-->>O: contributions (schema-validated, evidence-cited)
  O->>S: write facts/asks/commitments (version n -> n+1)
  O->>G: advisory check on proposal
  G-->>O: PASS / REQUIRE_USER / REPLAN / BLOCK + reasons
  O->>S: set state, record turn
```

| Does | Does not |
|---|---|
| Owns Situation state and is its only writer | Reason in free text about what to do next |
| Picks capabilities from a deterministic routing table (kind × missing information) | Let a capability pick the next capability |
| Enforces budgets per turn (calls, tokens, time) | Call providers or mutate anything |
| Bounds replans (two, then the user) | Retry indefinitely |
| Emits projection updates for clients | Hold state in memory between turns |

**[CODE]** Ask Xaviour already follows this shape for a single conversation turn: "route → retrieve → establish state → answer → (optionally) propose an action. Deterministic first" (`server/ask/ask.ts`).

---

## 6. Standard capability contract

**[vNEXT]** Every capability registers a manifest. The manifest is data the Orchestrator enforces; it is not a prompt.

| Field | Meaning |
|---|---|
| `id`, `version` | Stable identity; version recorded on everything it produces |
| `purpose` | One sentence |
| `owns` / `mustNot` | Responsibilities it has and explicitly does not have |
| `accepts` | Event types and Situation kinds it can be invoked for |
| `requiresContext` | Which context sections it needs (section 15) |
| `readers` | Read-only retrievers it may use, each scoped to the Situation's accounts |
| `dataScopes` | Which provider data classes it may see |
| `modelClass` | none, small, strong (section 14). The capability never names a vendor |
| `deterministicChecks` | Validation run on its output before it is accepted |
| `outputSchema` | Typed contribution schema; anything else is rejected |
| `evidenceRule` | Every item must cite evidence; uncited items are dropped |
| `confidence` | Required per item |
| `riskTags` | Tags it may raise (e.g. `mentions_pricing`, `possible_injection`) |
| `escalation` | When it must return "I cannot decide" instead of guessing |
| `timeoutMs`, `retry` | Bounded; a timeout is a result, not an exception |
| `idempotencyKey` | `(situationId, contextVersion, capabilityId, version)`: same inputs, same result reused |
| `audit` | What is recorded per invocation (content-free) |
| `learningSignals` | Which feedback types it consumes |

**There is no authority field a capability can set.** Authority is computed by policy from the action type, the recipient class and the user's grants (section 8). A capability that returns "send this now" has returned a proposal like any other.

```
Contribution
  capabilityId, version, situationId, basedOnContextVersion, presence (Post | Relay | Chrono | Scribe | Circle)
  items[]: Fact | Ask | Commitment | Deadline | PartyClaim | LinkSuggestion | ProposalDraft | CannotDecide
  each item: evidence[], confidence
  riskTags[], modelUse { class, inputTokens, outputTokens, costUsd, latencyMs }
```

---

## 7. Initial specialist definitions

**[vNEXT]** Five presences in the rail, four backend capability families plus two shared stores. The presence on a contribution is a label derived from the capability and the source; the rail reads real Situation state.

| Backend capability | Presence shown | Owns | Must not | Model class | Existing code to adapt **[CODE]** |
|---|---|---|---|---|---|
| `comm.understand` (one implementation, channel adapters for mail and chat) | Post for mail sources, Relay for chat sources | Intent, asks, replied-or-not, sensitivity tags, association hints | Decide importance; choose recipients; draft | none → small | `semantics.ts`, `replyDisposition.ts`, `RuleBasedAIProvider.ts` |
| `comm.prepare` | Post or Relay, by destination | Draft a reply or nudge from assembled context | Send; add recipients; cite uncited facts | strong | `drafter.ts`, `draftContext.ts` |
| `time.assess` | Chrono | Deadlines, conflicts, availability, proposed slots | Book or change events | none (small for free-text dates) | `google/calendar.ts`, `ask/schedule.ts` |
| `commitments.track` + commitment store | Scribe | Asks and commitments across Situations: open, fulfilled, at risk | Chase anyone | none → small | `actionables.ts`, `WaitingItem`. (`threadStates.ts` exists only on `feat/tidy-v3`, not on `main`; it is not production code) |
| `party.resolve` + party graph | Circle | Identity resolution, relationship class, boundary | Infer trust from model output alone | none | `senderProfiles.ts`, `Person` schema |
| Orchestrator | The Xaviour orb | Section 5 | Section 5 | none | — |
| Guardian (policy + optional verifier) | Not a presence; shown as "checked" on a proposal | Section 10 | Prepare or rewrite content | none; verifier class when risk requires | `actions/policy.ts`, `draftRecipients.ts` |

Presence attention is computed, not animated: bright when a Situation it contributed to is `needs_user`; soft when `prepared`; dim otherwise; a distinct "cannot check" appearance when its source lease is not live (section 21). The last one is a new requirement for the canvas.

No additional permanent capability is needed for the validation scenario. A files connector would be a connector, not a sixth presence.

---

## 8. Authority and delegation model

**[CODE]** The policy table already defines dispositions per action type (`actions/policy.ts`):

| Existing disposition | Example action types | Confirmation |
|---|---|---|
| `AUTOMATIC` | `READ_MESSAGE`, `READ_CALENDAR` | None |
| `POLICY_CONTROLLED` | `ARCHIVE_MESSAGE`, `APPLY_LABEL`, `MARK_READ` (all reversible) | None, "allowed under user-approved policy" |
| `PROPOSABLE` | `CREATE_DRAFT`, `COMPOSE_DRAFT` ("nothing leaves the mailbox") | None |
| `CONFIRMATION_REQUIRED` | `SEND_EMAIL` ("no rule path, no policy path"), `CREATE_CALENDAR_EVENT` | Single-use confirmation record |
| `CONFIRMATION_OR_RULE` | `TRASH_MESSAGE` (defined, not executable) | Confirmation or a standing rule |

**[CODE]** `evaluatePolicy` accepts `hasUserRule`, but `engine.execute` never passes it, so no standing-rule path is live today.

**[vNEXT]** The four authority levels map onto this without replacing it:

| Level | Meaning | Maps to |
|---|---|---|
| Observe | Read and classify | `AUTOMATIC` reads |
| Prepare | Drafts, plans, recommendations; no external effect | `PROPOSABLE` |
| Ask & Act | Execute after explicit approval | `CONFIRMATION_REQUIRED` |
| Delegated | Execute a narrow, pre-authorized class | `POLICY_CONTROLLED` today (reversible private changes); `CONFIRMATION_OR_RULE` plus a grant later |

Effective authority for one proposal is the **lowest** of: the global ceiling for the action type, the ceiling for the recipient class, the user's setting for that presence (Watch / Prepare / Propose actions on the canvas), and any matching delegation grant.

```
DelegationGrant
  id, userId, actionType
  scope: recipient parties or classes, source account, Situation kind, content constraint
  limits: per day, per counterpart
  createdFrom (the user.feedback event), expiresAt, revokedAt?
```

- A grant is created only by an explicit user action, shows its exact scope before it is saved, and can be revoked at any time.
- A grant cannot raise a global ceiling. In v1 no grant can authorize an irreversible external send; `SEND_EMAIL` stays confirmation-only as it is today.
- The system is designed to be useful with zero grants.

---

## 9. Policy engine

**[vNEXT]** One pure function, layered. Later layers can only tighten earlier ones, except a delegation grant, which can loosen within the ceiling above it.

| Layer | Content | Changeable by |
|---|---|---|
| 1. Global invariants | Section 26. Hard-coded | Nobody at runtime |
| 2. Action policy table | Disposition, reversibility, capability, executable flag per action type **[CODE]** | Code review |
| 3. Recipient-class ceilings | E.g. external recipients always require confirmation | Code review |
| 4. User grants and learned policy | Section 8, section 16 | The user, explicitly |
| 5. Situation constraints | "Never share this externally" on a piece of evidence or a party | The user |

Inputs are typed facts with provenance: action, recipients with their class and the provenance of that class, evidence origin classes, freshness, context version, account health, confirmation record, grants.

**Monotonic caution rule:** a label produced by a model may make the outcome stricter and never looser. "This recipient is internal" from a model is ignored; only a party class with deterministic or user-confirmed provenance can loosen anything. "This draft mentions pricing" from a model is accepted, because it only adds caution.

Output: `{ outcome, reasons[] }`, each reason a machine-readable code.

---

## 10. Guardian (policy with optional verifier inference)

**[vNEXT]** Guardian is the policy engine plus a catalogue of checks, run at two moments:

1. **Advisory**, when a proposal is drafted: decides whether it stays quiet, needs the user, or goes back for replanning.
2. **Authoritative**, immediately before execution, on freshly re-read provider state. **[CODE]** The engine already works this way: policy at propose time "is advisory only: it is re-run from scratch at execution time".

Verdicts, in precedence order: `BLOCK` > `REPLAN` > `REQUIRE_USER` > `PASS`. Each carries `reasons[]: { code, checkId, detail, evidence[] }`.

| Check | Kind | Fails to |
|---|---|---|
| Tenant, user and connector account match the Situation | Deterministic | BLOCK |
| Account usable, scope granted **[CODE: exists]** | Deterministic | BLOCK |
| Destination is the container the evidence came from | Deterministic | BLOCK |
| Recipients are thread participants only **[CODE: `draftRecipients.ts`]** | Deterministic | BLOCK |
| Recipient class resolved with trusted provenance | Deterministic | REQUIRE_USER |
| Disclosure: cited evidence origin vs recipient class (section 18) | Deterministic | REPLAN, then REQUIRE_USER |
| Attachment is the referenced object at the referenced revision | Deterministic | BLOCK |
| Source lease live and provider state freshly re-read, for every source the proposal relies on | Deterministic | **BLOCK `SOURCE_NOT_FRESH`** for consequential external mutations (authoritative mode). See "Freshness requirement" below |
| Proposal built on current `contextVersion` | Deterministic | REPLAN |
| Nobody (user or other) has replied since the proposal's basis | Deterministic re-read | REPLAN or resolve |
| No equivalent action already executed in this Situation | Deterministic | BLOCK |
| Approved content hash equals content to be sent **[CODE: body hash, draft revision etag]** | Deterministic | BLOCK |
| Authority and confirmation record valid for this proposal version **[CODE: exists]** | Deterministic | REQUIRE_USER |
| Every statement in the draft is supported by the facts it cites (lexical: the statement's words must appear in cited facts; greetings and sign-offs are exempt) | Deterministic | REPLAN `UNSUPPORTED_CLAIM` for a prepared draft; REQUIRE_USER `USER_ADDED_CLAIM` for the user's own edit |
| Content shows injection patterns (instructions aimed at the assistant) | Deterministic patterns | REQUIRE_USER, tag raised |
| A paraphrase conveys something the cited evidence does not (beyond the lexical check) | Verifier inference | REQUIRE_USER |
| Tone or content unsuitable for recipient class | Verifier inference | REQUIRE_USER |

**Freshness requirement (amendment A1).** Each action type declares what it needs:

| Requirement | Action types | When the source cannot be freshly verified |
|---|---|---|
| `required` | Consequential external mutations: `SEND_EMAIL`, `CREATE_CALENDAR_EVENT`, and any future post, update or cancel | Execution is refused with `SOURCE_NOT_FRESH`. The user can still see the proposal and the reason. Approving does not bypass the check; it succeeds only once freshness is restored and the authoritative check passes |
| `advisory` | Local or reversible private operations explicitly listed by policy, e.g. `CREATE_DRAFT` | Allowed; the result is marked "prepared on state as of …" |
| `none` | Reads | Not applicable |

"Freshly verified" means the authoritative Guardian could establish, from the provider, that the Situation is current, nobody already replied, the destination still exists, and the relevant context has not materially changed. In advisory mode a stale lease is reported on the proposal as `SOURCE_NOT_FRESH` so the canvas can say why it cannot be executed yet.

Verifier inference rules:

- Runs only when risk warrants it (external recipient, internal-origin evidence in context, a new commitment being made).
- Uses a different model or prompt from the preparer and sees the proposal and evidence, not the preparer's reasoning.
- Can only escalate. It can never turn a deterministic failure into a pass.
- Material disagreement goes to the user with both readings. It is never resolved by a third call.

---

## 11. Action lifecycle

### 11.1 Proposal versions

```
Proposal
  id, situationId, version
  basedOnContextVersion
  action                               a typed action from the existing closed vocabulary
  intent                               short derived sentence: what this accomplishes
  contentRef                           hash + length; where the content currently lives (11.2)
  citedEvidence[], citedFacts[]
  origin                               prepared | edited_by_user | replanned
  guardian: advisory verdict + reasons
  status                               drafted | presented | approved | executing | executed | failed | unknown | stale | withdrawn
```

A user edit creates version n+1 with origin `edited_by_user`. Approval binds to exactly one version and its content hash.

### 11.2 Where draft content lives

**[CODE]** Draft bodies are not persisted by Xaviour; `SEND_EMAIL` sends an existing provider draft identified by `draftId`, with the draft's revision id acting as an etag so "the send is refused if the draft changed after the user reviewed it".

**[vNEXT]** Keep that. A proposal persists the intent, the hash and the references. **Drafting is on demand (decided, Phase 2.5):** a material change only marks existing proposals stale. The strong model runs when the user opens the decision, or when a preparation policy judges the Situation settled (no material change for a set period). The text becomes a provider draft only when the user moves to send; nothing is placed in the user's Drafts unprompted.

### 11.3 Stale-context invalidation

`contextVersion` rises only on **material** change:

| Material (invalidates proposals) | Not material |
|---|---|
| New inbound message in a linked container | Read/unread or label change |
| Anyone replies (user outside Xaviour, or another participant) | A fact re-derived with the same value |
| A deadline, meeting time or participant changes | A lease renewal |
| A link is added, retracted, merged or unmerged | Presence attribution changes |
| An ask or commitment changes status | |
| A cited source's lease expires | |

A proposal whose `basedOnContextVersion` is behind becomes `stale`. A stale proposal cannot be approved; the user sees "this changed since it was prepared" with what changed, and a fresh version.

### 11.4 Approve to receipt

```mermaid
sequenceDiagram
  participant U as User
  participant API as Decision API
  participant G as Guardian
  participant EX as Executor (existing engine)
  participant PR as Provider
  participant S as Situation store
  U->>API: decision: approve(proposalId, version, contextVersion, contentHash)
  API->>S: session user owns it? versions and hash current?
  API->>API: server creates the human-origin request (never from the client)
  API->>G: authoritative check on fresh provider state
  G-->>API: PASS
  API->>EX: propose -> confirm -> execute (idempotency key)
  EX->>PR: one call
  PR-->>EX: result
  EX-->>API: SUCCEEDED | FAILED_* | UNKNOWN_NEEDS_RECONCILE
  API->>PR: read back (verification)
  API->>S: state resolved, receipt written, feedback event recorded
```

---

## 12. Execution and writeback semantics

**[CODE]** The engine's order is fixed and fail-closed: resolve proposal → resolve and prove account ownership → capabilities from granted scopes → confirmation record → policy → idempotency reservation → confirmation consumption → external-start commit → provider call → durable completion (`engine.ts` header). Execution states: `RESERVED → EXTERNAL_STARTED → SUCCEEDED | FAILED_RETRYABLE | FAILED_FINAL | UNKNOWN_NEEDS_RECONCILE` (`0004_action_engine.sql`).

**[CODE]** Two facts shape the vNext path:

- `SEND_EMAIL` and `COMPOSE_DRAFT` are `humanOnly`: a proposal with origin `ai_recommendation` or `system` is refused before any call (tested in `injection.test.ts`).
- The propose route takes `origin` from the request body, so `humanOnly` is "not a defence against a compromised page"; the real gate is the confirmation record plus the revision-pinned preview (`policy.ts` comment).

**[vNEXT]** vNext does not reproduce that trust boundary (amendment A3). The Decision API has no `origin` field and rejects one if sent. Human origin is established by the server only when all of these hold: the authenticated session user submitted the decision; the proposal exists and belongs to that user; `proposalVersion` matches; `contextVersion` matches; the content hash or revision matches; the confirmation record is valid. The server then builds the human-origin execution request from that verified decision. Web, iOS and voice submit a decision, not an authority claim.

**[vNEXT]** Consequences:

- Capabilities can lead to at most a `CREATE_DRAFT` proposal (recipients bound to the thread). The send itself is always a user-origin action on the exact draft revision the user reviewed. vNext adds preparation and checking around the engine; it does not add a second way to send.
- **Writeback verification** is a new step after `SUCCEEDED`: read the provider and confirm the effect exists (the sent message is in the container; the event is on the calendar). **[CODE]** Today only archive and unarchive can be reconciled from provider state (`reconcileUnknown`). Verification readers for send and calendar are an addition to the Executor, to be designed in Phase 3 and proposed for explicit approval, since the engine is production code.
- **Echo handling:** the connector will later report our own send as a `message.sent` event. It is matched to the execution's provider reference (a T1 key) and recorded as confirmation, not treated as new input.
- An `UNKNOWN_NEEDS_RECONCILE` outcome puts the Situation in `needs_user` with a plain statement that the outcome is unknown. It is never retried blindly **[CODE: existing rule]**.

---

## 13. Idempotency and duplicate prevention

| Layer | Key | Status |
|---|---|---|
| Event intake | `dedupeKey` | [vNEXT] |
| Link | `(situationId, eventId)` unique among active links | [vNEXT] |
| Orchestrator turn | `(situationId, contextVersion, step)` | [vNEXT] |
| Capability call | `(situationId, contextVersion, capabilityId, version)`, result reused | [vNEXT] |
| Proposal | One live proposal per `(situationId, actionType, contextVersion)` | [vNEXT] |
| Confirmation | At most one live confirmation per proposal; single-use | [CODE] unique index, `consumed_at` |
| Execution | `(tenant, user, account, action type, idempotency key)` unique | [CODE] `action_executions_idempotency_uniq` |
| One proposal, one execution | A fresh slot against an executed proposal is closed as `proposal_already_executed` | [CODE] |
| Calendar insert | Keyed to its proposal id | [CODE] `eventKey: proposal.id` |
| Semantic duplicate | Guardian re-reads the container: an equivalent reply already exists | [vNEXT] |
| Retry | Only `FAILED_RETRYABLE` (failed before the provider call) may retry | [CODE] |

A double tap, a client retry, a worker restart and a redelivered queue message all land on one of these keys.
