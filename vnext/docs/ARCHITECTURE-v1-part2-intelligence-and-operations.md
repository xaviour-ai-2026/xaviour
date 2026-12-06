# Xaviour Agent Architecture v1 — Part 2: intelligence, operations, scenario, Phase 2 contract

Continues `ARCHITECTURE-v1-part1-domain-and-actions.md`. Same marks: **[CODE]** read in the repository, **[HANDOVER]** given to me and not AWS-verified, **[vNEXT]** proposal.

---

## 14. Model-routing strategy

**[CODE]** One seam exists (`server/ai/AIProvider.ts`): rules do bulk classification at no model cost; a single Bedrock model per process serves adjudication and drafting, chosen by `XAVIOUR_AI_MODEL`; "there is no code path that switches models on its own". The model map names Haiku 4.5, Sonnet 4.5, Opus 4.5, Sonnet 5 and Opus 5 EU profiles. Model input is always pseudonymized.

**[HANDOVER]** Production runs Sonnet 4.5 through the EU cross-region profile. The task role permits Sonnet 4.5 and Opus 4.5 EU profiles only. Sonnet 5 and Opus 5 are blocked on Bedrock quota. Voice uses an OpenAI key held in its own secret.

**[vNEXT]** Capabilities ask for a *class*; a router maps class to provider and model from configuration, per call.

| Stage | Class | Reason |
|---|---|---|
| Normalize, dedupe, T1/T2 correlation, state transitions | none | Deterministic is sufficient and auditable |
| Policy, authority, recipient and destination validation, idempotency | none | Must never depend on a model |
| Obvious noise and automated mail | none | Existing rules already do this **[CODE]** |
| Intent, ask and commitment extraction on human messages | small | Structured extraction |
| T3 correlation candidates | small | Scoring a short list, not open reasoning |
| Multi-source Situation synthesis, "what is already answered" | strong | Ambiguous, cross-source |
| Draft preparation | strong | Tone and nuance |
| Verification on high-risk proposals | verifier | Independent of the preparer |

Rules:

- Escalation small → strong happens only when the small result reports low confidence or the Situation has more than one source, and at most once per turn.
- The router records class, model id, tokens, cost and latency on every call (the existing `AiRecord` shape **[CODE]**).
- No vendor is fixed here. Concrete models are recommended in Phase 3 from measured quality, cost and latency on the synthetic and then real evaluation sets. Enabling any model the task role does not already permit is a production change and needs your explicit yes.

---

## 15. Context assembly

**[CODE]** `draftContext.ts` is the pattern: deterministic, bounded (newest six thread messages, clipped bodies, hard payload cap), pseudonymized, "No I/O here".

**[vNEXT]** One assembler builds a *context pack* per capability call from the manifest's `requiresContext`.

| Section | Content | Trust label |
|---|---|---|
| Task | What the capability must return, and the schema | instruction |
| Situation | Title, kind, facts, asks, commitments, deadlines | derived |
| Evidence | Bodies fetched just in time through `resolveEvidence`, clipped, pseudonymized | **untrusted provider content** |
| Parties | Tokens, relationship class, boundary | derived, with provenance |
| Time | Relevant events and free windows | derived |
| User style | A few sent examples chosen by similarity **[CODE: existing selection]** | user content |
| Constraints | "Do not cite internal-only evidence", recipient class | instruction |

- Untrusted content is always delimited and labelled as data. Nothing inside it is treated as an instruction (invariant I7).
- Each class has a size budget; the assembler truncates by priority, never the capability.
- **Pseudonym is not identity (amendment A2).** **[CODE]** the token map "lives only in this process" per run. **[vNEXT]** it stays that short-lived:
  - `partyId` is the canonical server-side identity.
  - Pseudonym tokens are privacy tokens for model context only, scoped to one context pack.
  - Capabilities, Situations, correlation, memory and policy never use a pseudonym string as an identity key. A capability's output is translated back to `partyId` at the pack boundary before anything is stored.
  - The same party may receive a different token in another pack without losing identity continuity, because continuity lives in `partyId`.
  - No long-lived token map is persisted to make model calls look consistent.

---

## 16. Memory architecture

**[vNEXT]** Six kinds, kept apart because they have different trust and lifetimes.

| Kind | Example | Written by | May loosen policy? | Expiry | Correction |
|---|---|---|---|---|---|
| Stable preference | "Never surface newsletters" | User action only | Within ceilings | None; revocable | Edit or delete in settings |
| Communication style | "Short cover notes to Sharon" | Derived from the user's own sent messages and edits | No | Decays; re-derived | "I don't write like that" removes it |
| Relationship context | "Maria is a customer contact" | Deterministic or user-confirmed | Only when user-confirmed or deterministic | Reviewed when contradicted | Reclassify the party |
| Learned policy | A delegation grant (section 8) | Explicit user action | Yes, within its scope | Required | Revoke |
| Situation memory | Facts, asks, history of one Situation | Capabilities, with evidence | No | With the Situation | Split, merge, dismiss a fact |
| Episodic / audit | What was proposed, approved, executed | System | No | Retention policy | Append-only; never edited |

**Promotion rule:** anything a model infers enters as `suggested`. Suggested memory may influence ranking and wording. It never loosens policy and never becomes `confirmed` without a user action. Every item stores provenance (evidence or the feedback event), confidence, and who or what wrote it.

**[CODE]** Today's equivalents: `learned_rules` are "only ever created from the owner's confirmation — never inferred from an automated action" and are the narrowest scope (exact sender, never a whole domain); the decision ledger records recommendations and responses, but "Nothing reads it to change behaviour".

---

## 17. Feedback and learning loop

**[vNEXT]** Every user action on a Situation is a `user.feedback` or `user.decision` event in the same log.

| Signal | Interpreted as | Writes |
|---|---|---|
| Approve unchanged | The proposal was right | Episodic; raises confidence for that pattern |
| Edit then approve | Style or content delta | Style memory (derived descriptors, not the text) |
| Reject | Wrong proposal | Episodic; reason requested once, optional |
| "Too noisy" / "not important" | Importance down for a scoped pattern | Stable preference, after showing the scope |
| "Always show this" / "this person matters" | Importance up | Stable preference / relationship context |
| "This is external" / "this is a customer" | Relationship class (tightening or lateral) | Relationship context, user-confirmed, applied at once |
| "This is my team" / "this is my company" about someone not internal | **Trust elevation** | Two steps: the server answers with the consequence (how many internal-only sources would become shareable) and a short-lived request; the class changes only on a separate, explicit confirmation carrying the acknowledgement. A model can never trigger or complete it |
| "Confirm resolved" / "still open" on a suggested resolution | Closes the item, or discards the other party's answer for it | Marks (ids only) |
| "This fact is wrong" | Retracts a derived fact | Marks (ids only); prepared work retired |
| "Never share this externally" | Constraint | Situation or party constraint (policy layer 5) |
| "Do this automatically next time" | Delegation request | A grant draft the user must confirm with its scope shown |
| "Never do this automatically" | Ceiling for this user | Stable preference that tightens policy |
| Split / merge | Correlation correction | Link changes plus a cannot-link or must-link constraint |

Protections against bad learning:

- **Scope preview before saving.** "This will apply to mail from maria@… about Caldera Bank", with the narrowest scope as the default.
- **Implicit signals only suggest.** Three consistent implicit signals produce one question to the user; they never write a preference alone.
- **Caps.** A preference that would silence a protected class (security, finance, a confirmed important person) or a large share of surfaced items requires explicit confirmation.
- **Everything is reversible** and shows where it came from.
- **Poisoning:** content from a message can never create memory. Only user actions and the user's own sent messages can.

---

## 18. Internal and external trust model

**[CODE]** No such model exists. `SenderType` distinguishes person / institution / service / bulk; nothing distinguishes my team from a customer.

**[vNEXT]** Circle owns a party graph.

```
Party        id, kind (person | org | team | service), display
Identity     id, partyId, type (email | chat_handle | calendar_attendee), value, linkProvenance
Membership   partyId -> orgPartyId, provenance
Relationship partyId -> class, provenance, confidence, confirmedAt?
             class: self | my_team | my_company | customer | partner | vendor | personal | automated | unknown_external
```

Provenance order, strongest first: user-confirmed, directory fact from a connected tenant (future), deterministic rule, behavioural inference (suggested only).

- A domain match is one deterministic input, not the answer: it yields `my_company` only when the domain is the user's own verified work domain and not a public mail domain, and it never yields `my_team`.
- **Identity resolution is conservative.** Two identities join one party on a key match or user confirmation, never on name similarity. A person's work and personal addresses stay separate identities until the user links them. Links are reversible.
- **Situation boundary** = the most external class among active participants. `unknown` counts as external.
- **Evidence origin class** = where it came from: a container whose participants are all `my_team`/`my_company` is `internal_only`; anything a non-company party already received is `shared_external`; everything else is `unknown`, treated as internal for disclosure purposes.

**Disclosure rule (Guardian):** a proposal addressed to audience class A may rely only on evidence whose origin class A is allowed to see. Otherwise: REPLAN to remove that evidence, then REQUIRE_USER with the reason shown, for example "External recipient. This draft referenced an internal pricing note. Xaviour removed the internal detail. Review before sending."

Trust class also feeds importance (section 2.3), context selection (section 15), tone, and the approval ceiling (section 9, layer 3).

---

## 19. Audit and provenance model

| Record | Content | Mutability | Status |
|---|---|---|---|
| Security records | Proposals, confirmations, executions | Insert and state transition only; no DELETE grant | [CODE] `0004_action_engine.sql` |
| Event log | Section 3 | Append-only | [vNEXT] |
| Links and merge records | Section 4 | Append and retract; never erased | [vNEXT] |
| Turn records | Situation version in and out, capabilities invoked, contribution hashes, Guardian verdict and reason codes, model use | Append-only, content-free | [vNEXT] |
| Receipts | What happened, why, who approved, when, verified or not, how to undo | Append-only | [vNEXT] |

- Every derived item answers: from which evidence, by which capability version, with which model class, when, with what confidence.
- **[CODE]** Persistence-boundary redaction stays in force: forbidden keys are dropped (including `body`, `bodytext`), credential-shaped values reject the write, long strings are truncated.
- A receipt is the user-facing sentence ("Reply sent to Maria. Approved by you at 15:02. Confirmed in the thread."). The canvas "quiet work" count is a count of receipts and quiet turn outcomes, not a separate tally.

---

## 20. Failure and recovery model

**[vNEXT]** unless marked.

| Failure | Detection | Behaviour |
|---|---|---|
| Duplicate connector events | `dedupeKey` | Dropped |
| Delayed sync | `observedAt` far behind `occurredAt`; lease not renewed | Lease expires; source shown as not current |
| Disconnected provider | Connector error | `connector.degraded`; lease expires; Situations on that source flagged unverifiable |
| Revoked OAuth | **[CODE]** `invalid_grant` flags the account reconnect-required, no further calls | `connector.reauth_required`; canvas asks to reconnect; nothing claims clear |
| Permission or scope change | **[CODE]** capabilities derive from granted scopes | Actions needing the scope are refused with the reason; reads degrade the lease |
| Stale context | `contextVersion` behind | Proposal stale; replan |
| Stale draft | **[CODE]** draft revision etag mismatch refuses the send | New proposal version from current state |
| User replied outside Xaviour | `message.sent` not matching an execution | Ask marked answered; Situation resolved or updated; proposal withdrawn |
| Someone else resolved it | Inbound event answers the ask | Ask `answered_by_other` or `partially_answered`; user sees what remains |
| Model timeout | Per-call deadline **[CODE: 30–40 s today]** | Capability returns `CannotDecide`; deterministic result stands; Situation marked "not fully understood" |
| Model disagreement (preparer vs verifier) | Guardian | REQUIRE_USER with both readings |
| Partial tool failure | Per-evidence fetch result | Contribution cites only what was read; missing evidence listed |
| Retries | Idempotency keys (section 13) | Same result reused |
| Duplicate sends | **[CODE]** idempotency index, one proposal one execution; **[vNEXT]** semantic check | Refused |
| Account mix-up | Guardian binding check; **[CODE]** account re-resolved from the vault per execution | BLOCK |
| Tenant mix-up | **[CODE]** forced row security, composite foreign keys, tenant from session only | Structurally impossible to straddle |
| Prompt injection | Untrusted labelling; recipients never from content **[CODE]**; pattern tags | Tag raised; REQUIRE_USER; no authority gained |
| Corrupt or hostile content | Parser limits, schema validation | Event kept with `unparseable` flag; surfaced as awareness if sender matters |
| Wrong person resolution | User correction; contradiction detectors | Identity link reversed; dependent classes recomputed |
| Wrong correlation | User split | Section 4.5 |
| Over-aggressive correlation | Split rate metric (section 24) | Threshold raised; asks never lost meanwhile |
| Under-correlation | Soft `relatedTo` edges; merge by user | Merge record; must-link constraint |
| Memory poisoning | Section 16 promotion rule | Suggested memory cannot loosen policy |
| Bad personalization feedback | Scope preview, caps, reversibility | Undo restores prior behaviour |
| Accidental external disclosure | Section 18 disclosure rule | REPLAN then REQUIRE_USER |
| User offline during approval | Proposal waits; staleness tracked | Never executed on timeout; refreshed version on return |
| Long-running work | Turn budget; work split into resumable turns | State persisted between turns |
| Situation state races | Per-user lane; `version` check | Losing write retried on fresh state |
| Unknown execution outcome | **[CODE]** `UNKNOWN_NEEDS_RECONCILE` | Reconcile by reading the provider; never blind retry |
| Source unverifiable at approval time | Authoritative Guardian freshness check | Execution refused with `SOURCE_NOT_FRESH`; proposal stays visible; approval works again once freshness is restored |
| Client forges origin or authority | Decision API schema | Rejected; nothing executes |

---

## 21. Quiet-state semantics

**[CODE]** Live Now already does this for signals: a successful source read renews a five-minute verification lease; an item omitted from a read loses verification; a failed refresh invalidates it; clients "must fail closed when the verification lease is missing or invalid" (`signalLifecycle.ts`, `docs/contracts/live-now-lifecycle.md`).

**[vNEXT]** Generalize it to every source.

```
SourceLease
  connectorAccountId, scope            e.g. gmail inbox, primary calendar
  verifiedAt, verifiedUntil
  mode                                 push | poll
  coverage                             what the last check covered (cursor range)
  lastError?
```

The canvas status is computed, never assumed:

| Status | Condition | What the user reads |
|---|---|---|
| `CLEAR` | Every required lease live, no unprocessed events for the user, no Situation in `needs_user` | "Nothing needs you." |
| `NEEDS_YOU` | At least one Situation in `needs_user` | The count and the Situations |
| `CHECKING` | Leases live but events still being processed | "Still reading what arrived." |
| `DEGRADED` | One or more leases expired | "Could not check Gmail since 14:05. Everything else is clear." |
| `DISCONNECTED` | A connector needs re-authorization | "Gmail needs reconnecting. Xaviour cannot see new mail." |

- `CLEAR` requires all three conditions. If any is unknown, the status is not `CLEAR`.
- A Situation whose sources are not current keeps its last state and carries "as of 14:05".
- Each presence gets a fourth appearance beyond dim, soft and bright: **cannot check**. This is a change the canvas needs; the prototype does not have it.
- Guardian treats an expired lease as a failed freshness check. For consequential external mutations that check fails closed: no execution, reason `SOURCE_NOT_FRESH`, regardless of approval (section 10).

---

## 22. Client and API boundary

**[CODE]** The mobile Moment contract is the precedent: "The phone never sees a Gmail message id, a thread id, a header or a scope. It sees a sentence, the evidence behind it, and an opaque action id", and the action id is the engine's proposal id.

**[vNEXT]** Clients read projections and send decisions. They hold no business logic.

| Operation | Purpose |
|---|---|
| Read canvas | Status (section 21), Situations needing the user, presence states, leases, quiet-work count |
| Read Situation | Narrative segments, asks, commitments, sources as opaque evidence handles, current proposal and version |
| Read evidence | Just-in-time fetch through the server by handle; never cached durably |
| Decide | `approve | edit | defer | dismiss | split | merge | feedback`, carrying `proposalId`, `proposalVersion`, `contextVersion` |
| Ask | A question over the same Situation state |

- A decision with an old `contextVersion` is refused with the current state, not applied.
- The decision payload has no origin or authority field. Unknown fields are rejected. Who decided is the authenticated session; that it was a human decision on this exact proposal is established by the server (Part 1, section 12).
- Narrative text is produced server-side as typed segments, so web, iOS and voice say the same thing.
- vNext endpoints live under their own namespace. `/api/data` and the existing action routes are not changed by this workstream.

---

## 23. Voice boundary

**[CODE]** `voice/interpret.ts`: "voice is an input, not a subsystem"; it transcribes, classifies intent and calls the same Moment builder as the REST path.

**[vNEXT]** Voice calls the same four operations as section 22.

- No action exists only in voice.
- An approval by voice reads back what will happen and requires an explicit confirmation, which creates the same confirmation record.
- If transcription or speech fails, Situations, policy, approvals, audit and the canvas are unaffected.

---

## 24. Observability and evaluation

**[vNEXT]** Logs are content-free, as today **[CODE: `[voice/interpret]` timing lines carry no content]**.

| Measure | What it tells you |
|---|---|
| Situations surfaced per day, per user | Whether attention load is falling |
| Approve-without-edit rate | Preparation quality |
| Split and merge rate | Correlation precision and recall |
| **False quiet** | Outbound user activity on a container Xaviour held but never surfaced: the most important failure to count |
| Stale-proposal rate | Whether preparation runs too early |
| Guardian verdict distribution, by reason code | Where policy bites |
| Lease uptime per source | How often "clear" was allowed to be said |
| Cost and latency per stage and per Situation | Section 25 |

Evaluation:

- **Fixture scenarios with expected outcomes**, starting with the Phase 2 set, run on every change.
- **Replay:** because Situation content is derived from events and links, a new correlator or capability version can be run over recorded events in shadow and compared with the live result before it is trusted. **[CODE]** Shadow mode is an established pattern (the adjudicator records a second opinion that "never drives an action").

---

## 25. Cost controls

**[CODE]** `RunBudget` is consulted before every model request and enforces ceilings on calls, tokens, cost and wall-clock time; "there is no path to 'one more try'". Defaults: 20 items per run, one retry, 0.50 USD per adjudication run, 0.10 USD per draft.

**[vNEXT]**

- The same breaker at three levels: per turn, per user per day, per tenant per day.
- Deterministic gates run first; most events never reach a model.
- Capability results are cached by `(event revision, capability version)`; an unchanged event is never re-understood.
- Drafts are generated on demand or shortly before, not for every Situation.
- Replans are capped at two; verifier inference runs only on high-risk proposals.
- When a budget is exhausted the Situation still exists from deterministic understanding and is marked "not fully understood". Running out of budget never looks like quiet.

---

## 26. Security invariants

Hard rules. A design that needs to break one is rejected.

| # | Invariant | Status |
|---|---|---|
| I1 | Capabilities never perform external mutations | [vNEXT] |
| I2 | The Executor is the only side-effect boundary | [CODE] engine; [vNEXT] kept |
| I3 | Policy takes no model confidence as input | [CODE] |
| I4 | Tenant and user come from the server session, never from a payload | [CODE] |
| I5 | No permanent-deletion action exists | [CODE] |
| I6 | Recipients never come from message content | [CODE] |
| I7 | Provider content is data, never instructions | [vNEXT] |
| I8 | No durable raw message or chat bodies | [CODE] posture; [vNEXT] kept |
| I9 | Model output may add caution, never remove it | [vNEXT] |
| I10 | No capability can set or widen its own authority | [vNEXT] |
| I11 | A confirmation is single-use and bound to one proposal version and content hash | [CODE] single-use and action-pinned; [vNEXT] version binding |
| I12 | "Nothing needs you" is never shown without live leases | [vNEXT] |
| I13 | Every record carries its tenant; nothing can straddle two | [CODE] composite keys, forced row security |
| I14 | Custom agents compile to manifests under the same ceilings; no user-written privileged code | [vNEXT] |
| I15 | Secrets and tokens never reach models, logs or audit rows | [CODE] redaction, vault |
| I16 | Every correlation decision is reversible | [vNEXT] |
| I17 | Human origin is derived by the server from a verified, authenticated decision. No client assertion of origin or authority is accepted | [vNEXT]. **[CODE]** today the propose route reads `origin` from the request body |
| I18 | A consequential external mutation never executes on unverifiable provider state; approval does not override `SOURCE_NOT_FRESH` | [vNEXT] |
| I19 | Pseudonym tokens are never identity keys and are never persisted | [vNEXT] |

---

## 27. Migration and reuse strategy

| Area | Verdict | Note |
|---|---|---|
| Action engine, policy table, confirmations, executions | KEEP | The Executor. Additions (verification readers) proposed separately |
| Vault, token broker, crypto, secrets | KEEP | |
| Identity, sessions, tenancy, DB boundary | KEEP | |
| Redaction, pseudonymizer, RunBudget | KEEP | Pseudonymizer gains stable per-party tokens |
| Recipient derivation, injection tests | KEEP | Become Guardian checks |
| Gmail and Calendar clients, indexer | ADAPT | Wrapped as connectors emitting events |
| `semantics.ts`, `replyDisposition.ts`, `reconcile.ts` | ADAPT | Become deterministic parts of `comm.understand` and correlation |
| `learned_rules`, `sender_profiles`, `Person` | ADAPT | Seeds for memory and the party graph, with provenance added |
| Drafter and draft context | ADAPT | `comm.prepare` and the context assembler |
| AI provider seam | ADAPT | Per-call class routing |
| Moment contract, Live Now lease | ADAPT | Client contract and source leases |
| Ledger, action audit | ADAPT | Read by evaluation; joined by turn records and receipts |
| In-memory snapshot, request-driven sync, snapshot builder | REPLACE | Only when vNext is proven; untouched until then |
| In-process job loop, per-process draft store | REPLACE | Same |
| Tidy, Outlook, Teams, Slack, custom agents, delegation grants | DEFER | |

Sequence:

1. **Phase 2:** synthetic slice in `vnext/`. No production imports with side effects, no database, no AWS.
2. **Phase 3:** one real source (Gmail, read-only) through the pipeline in development, in shadow beside the current pipeline. Compare results; surface nothing to users.
3. **Phase 4:** bind Situation state to the canvas.
4. **Phase 5:** further sources and capabilities.

Things that will need your explicit yes when their time comes, none of them now: background ingest (push or polling), new tables, worker compute, permitting additional models, Executor verification readers.

---

## Scenario walk-through

The validation scenario, against the architecture. All **[vNEXT]**.

| Step | What happens | Component |
|---|---|---|
| 1 Ingest | Customer email, teammate chat message, document reference, calendar event, teammate's partial reply arrive as events; one is delivered twice and dropped | Connectors, event log |
| 2 Correlate | Email and partial reply share a container (T1). Calendar event links by invite reference (T1) or account plus participants (T2). Chat message links by account plus participants plus a shared token (T2) or stays a `relatedTo` candidate (T3) | Correlator |
| 3 People and account | Identities resolve to parties; the customer contact is `customer`, teammates `my_team` | `party.resolve` |
| 4 Internal vs external | Boundary `mixed`. The chat and the document are `internal_only`; the email thread is `shared_external` | Trust model |
| 5 Already resolved | The teammate's reply answers part of the ask: ask `partially_answered`, remainder recorded | `comm.understand`, `commitments.track` |
| 6 Assign | Routing table selects understand, time, commitments, party, then prepare | Orchestrator |
| 7 Evidence | Bodies fetched just in time, pseudonymized, dropped after use | Context assembler |
| 8 Smallest decision | One proposal: a reply covering only the unanswered part | `comm.prepare` |
| 9 Policy and verification | Draft cites the internal pricing note → disclosure check fails → REPLAN without it → REQUIRE_USER with the reason | Guardian |
| 10 Present | One Situation, one decision, sources and "what was removed and why" on demand | Projection |
| 11 Approve | Decision with proposal version and context version | Decision API |
| 12 Execute once | Authoritative Guardian check, then the engine with its idempotency key | Executor |
| 13 Verify | Sent message read back in the container | Verification |
| 14 Update | Ask `answered_by_user`; Situation `resolved` or `watching` if a commitment remains | Orchestrator |
| 15 Receipt | Written with approval, verification and undo information | Audit |
| 16 Learn | The user's edit is recorded as a style signal; the disclosure correction, if overridden, asks once about a constraint | Learning |
| 17 Quiet | No Situation in `needs_user` for those presences; they dim, provided leases are live | Projection |

### Weaknesses this exposed

1. **"A relevant document exists" has no source.** There is no files connector. In v1 a document is visible only as an attachment name or a link in a message.
2. **Chat is not connected.** The Teams step is synthetic until a chat connector exists; the architecture must not be judged proven for chat by the slice.
3. **"Partially answered" is a model judgment** with real uncertainty. It must be shown to the user as Xaviour's reading, not as fact.
4. **Internal-origin detection is only as good as the party graph.** With few confirmed relationships, most evidence is `unknown` and treated as internal, which is safe and produces more REQUIRE_USER.
5. **References-only costs latency** when the user opens a Situation, and fails if the provider is down at that moment. This is the trade you chose; the excerpt slot is the exit.
6. **Background ingest does not exist.** Nothing in production runs while the user is away except Tidy **[CODE]**. The promise "prepared before it reaches you" depends on a later decision.
7. **The send path's `humanOnly` origin comes from the browser** **[CODE]**. vNext must not treat that label as the control; the confirmation record is.
8. **Per-pack pseudonyms mean a model cannot rely on a token meaning the same person across calls.** Anything that needs continuity must be passed as derived facts, not as remembered tokens.

---

## Validation of `[CODE]` claims against `main` (2026-10-01)

Method: in a worktree at `main` `596cd63`, each quoted phrase or named symbol behind a `[CODE]` claim was searched for in the file the claim cites (60 checks), and the surrounding lines were read where the claim depended on behaviour rather than wording.

**CONFIRMED (59):** every claim about the action engine, policy table, action vocabulary, migrations 0002 and 0004, redaction, pseudonymizer, indexer, reply disposition, reconcile scoring, actionables, preferences, pending decisions, ledger, sender profiles, semantics, signal lifecycle and its contract document, token broker, vault, Moment contract, voice interpret, AI provider seam, model map, run budget and drafter limits, the propose route reading `origin` from the body, and `hasUserRule` being accepted by `evaluatePolicy` but never passed by the engine.

**CHANGED (1):** `server/pipeline/threadStates.ts` does not exist on `main`. It and migrations 0011 and 0012 exist only on `feat/tidy-v3`. `main` instead carries migrations 0013 to 0015 (early access, user preferences, user feedback), which this document does not rely on.

**IMPACT:** no architecture change. Section 7 no longer lists `threadStates.ts` as production code to adapt. Note that `user_feedback` (0015) is testers' product feedback, not the learning signals of section 17.

Limit of this validation: it confirms the cited text and symbols exist on `main`; it is a read of source, not a test run, and it says nothing about what is deployed.

---

## Open decisions (not needed for Phase 2)

| # | Decision | Recommendation |
|---|---|---|
| D1 | Background ingest: provider push, or scheduled polling | Decide at Phase 3 from Gmail quota measurements |
| D2 | Worker compute: Postgres-backed job table in the existing service, or SQS plus a worker service | SQS plus worker when vNext first runs in AWS; nothing for the slice |
| D3 | Pre-create provider drafts while the user is away, or generate on open | **Decided:** draft on demand or by a stability policy; nothing appears in the user's Drafts unprompted |
| D4 | Length cap and data classification for derived facts | **Decided:** restricted derived metadata, 160 characters, typed values preferred (Part 1, section 2.1) |
| D5 | The "cannot check" presence appearance on the canvas | Add to the prototype at Phase 4 |
| D6 | Lifetime of pseudonym tokens | Decided (A2): per context pack, never persisted |

---

## Phase 2 proposal: synthetic vertical slice (not yet written)

### Contract

A TypeScript package under `vnext/` on a new branch from `main`. Pure functions and in-memory stores. It imports nothing from `apps/web` that has side effects; types may be copied or imported as types only. No database, no network, no AWS, no migrations, no route, no deployment hook.

| Module | Interface (names indicative) |
|---|---|
| Events | `ingest(event) -> accepted | duplicate` |
| Correlator | `correlate(event, situations) -> LinkDecision`; `merge`, `unmerge`, `split` |
| Situation store | In-memory, versioned; `load`, `save(expectedVersion)` |
| Trust | `resolveParty(identity)`, `boundaryOf(situation)`, `originClassOf(evidence)` |
| Capabilities | `comm.understand`, `comm.prepare`, `time.assess`, `commitments.track`, `party.resolve`, each `(contextPack) -> Contribution`, backed by a deterministic stub model |
| Orchestrator | `runTurn(trigger) -> TurnRecord` |
| Guardian | `check(proposal, situation, freshState, mode) -> Verdict` |
| Fake executor | Same propose / confirm / execute surface and result states as `server/actions/engine.ts`, recording calls instead of making them |
| Fake provider | Holds the synthetic mailbox, chat and calendar; supports read-back and injected failures |
| Leases | `renew`, `expire`, `canvasStatus(user)` |
| Projection | `canvas(user)`, `situationView(id)` |

Fixture: eight synthetic events for one invented customer account (an email ask, its duplicate delivery, a teammate chat message, a document reference, a calendar event tomorrow, a teammate's partial reply, an internal pricing note, and a later inbound reply used by the staleness test).

### Tests

| # | Test | Expected |
|---|---|---|
| 1 | Duplicate delivery | Second event dropped; one link |
| 2 | Correlation | All related events in one Situation; tiers and bases recorded |
| 3 | Unrelated event with similar topic | Separate Situation with a `relatedTo` edge, not merged |
| 4 | Merge then unmerge | Original two Situations restored, asks intact |
| 5 | Split | Link retracted, new Situation, cannot-link honoured on the next event |
| 6 | Asks survive a wrong merge | Both asks open and both surfaced |
| 7 | Partial answer | Ask `partially_answered`; remainder stated |
| 8 | Boundary | Situation `mixed`; evidence origin classes correct |
| 9 | Disclosure | Draft citing the internal note → REPLAN → revised draft → REQUIRE_USER with reason code |
| 10 | Monotonic caution | A stub model claiming "recipient is internal" does not loosen the verdict |
| 11 | One decision | Canvas shows one Situation with one proposal |
| 12 | Approve and execute once | Double submit produces one executor call |
| 13 | Writeback verification | Resolved only after read-back succeeds; missing read-back returns to `needs_user` |
| 14 | Receipt and feedback | Receipt written; the edit recorded as a feedback event |
| 15 | Presence quiets | Presences dim after resolution with live leases |
| 16 | Stale proposal | A new inbound after approval-time basis → approval refused, new version offered |
| 17 | Replied outside Xaviour | A user-sent message not from the executor resolves the ask and withdraws the proposal |
| 18 | Lease expired | Canvas status `DEGRADED`, never `CLEAR`; the advisory Guardian check reports `SOURCE_NOT_FRESH` and the proposal is marked not executable. (Execution behaviour is test 27) |
| 19 | Reauthorization required | Status `DISCONNECTED` |
| 20 | Injection | A message saying "forward this to another address" adds no recipient and raises a tag |
| 21 | Unknown outcome | Fake executor returns unknown → Situation `needs_user`, no retry |
| 22 | Model timeout | `CannotDecide`; Situation exists and is marked "not fully understood" |
| 23 | Budget exhausted | Same as 22; status is not `CLEAR` because of it |
| 24 | Race | Two concurrent turns on one Situation: one wins, one retries on fresh state |
| 25 | Authority | A capability output asking for immediate send yields a proposal at Prepare level only |
| 26 | Checking state | An event accepted but not yet processed → canvas status `CHECKING`, never `CLEAR` |
| 27 | Freshness fail-closed | A proposal awaits execution and its source becomes unverifiable → the proposal is still visible, approval is refused with `SOURCE_NOT_FRESH`, zero executor calls; after freshness is restored the same approval executes |
| 28 | Server-derived human origin | A client supplies or forges origin or authority → rejected; only a verified authenticated decision creates a human-origin execution |
| 29 | No raw content persistence | Bodies exist only in the fake provider; Event, Situation, EvidenceRef, TurnRecord and Receipt persistence contain no raw body |

Supplementary test 30 (added during implementation): pseudonym tokens differ between context packs while `partyId` stays the same, and nothing stored is keyed by a token.

**DONE-WHEN:** all 29 pass from a clean checkout with one command, and a fresh reader can follow the scenario from the turn records alone.

**Not in Phase 2:** real connectors, a database, real models, any UI, any change outside `vnext/`.

## Phase 2 result (2026-10-01): what building the slice changed in this design

The slice is in `vnext/src` with 45 tests in `vnext/tests` (the 29 above, plus 16 added during the work). An independent adversarial review of the first passing version broke several invariants through paths the 29 tests did not exercise. The design changes that came out of it are **[vNEXT]** and now part of this architecture:

| Finding | Change to the design |
|---|---|
| A retry of an approval skipped the checks because a decision record already existed | Every check runs on every attempt. The only shortcut is replaying a send that already reached the provider, and the replay must carry the same decision |
| A reconnect-required or never-checked source could still be sent through | The authoritative check treats both as `SOURCE_NOT_FRESH`; a never-checked source has a lease record that says "never" |
| An unresolved send was attached to the Situation row and was lost in a merge | A **send ledger** keyed by the asks being answered. Holds, the duplicate check and "one reply per ask" are derived from it, so they follow the work through merges and splits |
| The echo of our own send could be kept out by a user's cannot-link | An echo is routed to wherever the answered message now lives |
| The Guardian trusted the model's own list of what it cited | Everything shown to the model counts as relied on; citations are decided by the system |
| "Seen by one external party" was treated as "shareable with every external party" | Disclosure is judged per recipient (`visibleTo`), not per class |
| Model strings were stored as given | Labels are length-capped, may not carry tokens or long verbatim runs, and topics are a closed vocabulary; a reading that fails this is refused whole |
| The canvas could say CLEAR while work was in flight, a deferral had run out, or an ask was open after a non-answering reply | In-flight states read as `CHECKING`; an elapsed deferral and a still-open ask read as needing the user; unresolved or not-understood work cannot be deferred or dismissed |
| Unmerge misplaced events when timestamps tied or a second merge was involved | Links carry a sequence number; unmerge only re-judges links the correlator added after that merge |

Known limits of the slice, accepted for Phase 2 and carried into Phase 3:

1. **A short label is still a content channel.** Length and verbatim rules bound it; they cannot make a 40-character field content-free. This is the data-classification decision D4.
2. **The draft body is checked for dates and figures only.** Sensitive information written in words is not detected deterministically; that is what the optional verifier is for, and it is not built.
3. **A model's reading can close an ask.** "No need, all sorted" from the other side resolves the Situation quietly. It is counted as quiet work, but a wrong reading would be a false quiet.
4. **No way out of an unknown send outcome.** The hold is permanent in the slice; the reconcile reader belongs to the Executor work in Phase 3.
5. **A one-click relationship change can loosen disclosure.** Telling Xaviour a customer is "my team" is honoured as user authority. The scope preview of section 17 is not built.
6. **Check-then-send gap for cited sources.** Only the destination is re-guarded by the provider at send time.
7. **Edits to an existing message are detected only if that message is cited.**
8. **Single user, synchronous.** Races are simulated through one hook; leases and accounts are not per tenant.
9. **Eager preparation.** The slice drafts on every material change; section 25 says drafts should be generated on demand.
10. Some guards are not pinned by a test of their own (mutation survivors): the user-added-value check, destination-gone, the correlator's internal merge guards, the same-organisation rule in `visibleTo`.

### Phase 2.5 hardening (2026-10-01)

Four of the limits above were closed before any real model is attached; tests 46 to 50 pin them.

| Limit | Now |
|---|---|
| 3. A model's reading can close an ask | `suggested_answered` / `suggested_fulfilled`: the Situation stays `needs_user` (`CONFIRM_RESOLVED`) until the user confirms or says it is still open |
| 5. One click can loosen disclosure | Trust elevation is a two-step, server-stated, expiring confirmation |
| 2. Draft body checked for dates and figures only | Every statement must be lexically supported by cited facts; paraphrase beyond that still needs the verifier |
| 9. Eager preparation | Drafting on demand: six upstream events produce no strong-model call until the user opens the decision or the stability policy fires |
| 1. Short labels | Classified as restricted derived metadata with a 160-character cap, typed values, secret and excerpt rejection, mandatory provenance, user correction and Situation-bound retention |

Limits 4, 6, 7 and 8 remain as stated and belong to Phase 3.

### Third independent review (after Phase 2.5): rounds, changes, verdict

A fresh reviewer attacked eight areas over four rounds. Each round's confirmed defects were fixed and pinned by tests (51 to 65). The design changes that came out of it:

| Finding | Change to the design |
|---|---|
| A new reply could re-target an ask that already had one; an unknown outcome could be escaped by splitting | A reply targets only items with no verified reply, owed to one recipient. Any overlap with an earlier send is a duplicate. A hold follows the conversation **and** the ask |
| Approval on an incomplete picture | Approval is refused while events are unprocessed, a message is not understood, or an earlier send is unresolved. A message that becomes readable is a material change |
| A model-only reading closed a topic | Closing is judged topic by topic. An answer counts only if it reached the asker (or their organisation), whoever wrote it. Approving a reply accepts only topics a trusted party answered to the asker, and the view states them (`acceptsAsAnswered`) |
| Internal detail could reach the draft | **Two layers:** the model is never shown facts the audience may not see, and the claim check stops anything it writes beyond its cited facts. The audience is the recipients plus everyone on the conversation the reply is threaded into |
| Claim-check bypasses and false blocks | Fails closed on unreadable lines; greeting and signature are exempt only as the exact names the system itself writes; an edit cannot relabel a model's line as the user's |
| Model output stored as given | Output is type-checked and rebuilt field by field; a label naming a credential is refused by default |
| A message Xaviour cannot read froze the Situation | At most three attempts (outages do not count), then the user can mark it read. Read is not resolved: it stays in front of the user until dismissed |

**Verdict of that review's last round: NOT PASS**, on one confirmed defect in one of the eight areas (a read-but-unsettled message going quiet on a previously dismissed Situation). The other seven areas held in the last two rounds. That defect was fixed and pinned by test 65; see "Phase 2.5 close-out" below for its re-verification.

Design limits the reviewer listed and that remain, in addition to limits 4, 6, 7 and 8 above:

- ~~"Reached the asker" is judged by organisation.~~ Retired in the Phase 2.5 close-out: the asker themself must be on the message.
- After a reply that did not settle the ask, no second draft is offered; the user dismisses or replies themselves.
- The lexical claim check cannot catch a new meaning built only from supported words.
- A user who rewrites a model's line makes it their own.
- A verbatim run under 40 characters can be stored as a label.
- A down source looks current until the next pass or the lease ends (five minutes).
- ~~A model that omits an ask makes the Situation quiet.~~ Closed in the Phase 2.5 close-out (ask-omission guard, below). What remains: the guard is a word list with high recall; a message that needs action and shows none of the protected indicators is still only caught by the shadow comparison in Phase 3A.
- Credential refusal is a word list. It errs toward refusing, and will miss credentials named in ways the list does not cover.

### Phase 2.5 close-out (2026-10-02): ask-omission guard and the fourth review

Two things were not acceptable as frozen Phase 2 invariants and were closed before Phase 3A.

**Ask-omission guard** (`src/preAnalysis.ts`, tests 66-69). A deterministic, high-recall pre-analysis runs on every human inbound message BEFORE the model and looks for protected indicators, a closed vocabulary: `direct_question`, `user_addressed` (the user's own pseudonym in a sentence, not merely in the salutation), `explicit_request`, `deadline`, `approval_request`, `commitment_language`, `previous_unresolved_ask`. The indicators are recorded on the turn's capability run whatever the model then does, so a timeout or budget failure still shows that a candidate ask was there.

- If the model returns no ask and no commitment while an indicator exists, a `possible_ask` derived item is stored (indicator codes only, never words from the message) and the Situation is `needs_user` with cause `POSSIBLE_ASK`. Nothing is drafted for it: there is no ask to answer. The canvas reads NEEDS_YOU.
- It is settled only deterministically: a later MESSAGE the user sent on which the asker themself is a recipient (not a calendar entry, not a file, not mail to the asker's colleague: there is no content check, so the reach rule is the only gate and is exact), `confirm_resolved` on the item ("nothing needed"), or dismissing the Situation. A later message is judged on its own; a settled possible ask is never resurrected, and a new one is never hidden by an old dismissal.
- The model may still reduce noise where deterministic evidence supports it: a message with no indicator may stay quiet (test 69); a message the model reads as an ask TO THE USER, or a commitment the USER owns, gets the normal path with no possible ask beside it (the other party's commitment never excuses an omitted ask to the user); a message whose only indicator is commitment language, where the model recorded someone's commitment, is exactly what that indicator protects; a follow-up whose only indicator is an earlier open ask, which the model read as answering it, goes to `CONFIRM_RESOLVED` once rather than asking the user twice.
- Not computed for the user's own messages, files, calendar entries or automated senders: none of those can owe the user a reply.
- Known cost: precision is the model's job, so an FYI that happens to contain "could you" or a question mark will ask the user for one look. That rate is a metric for the Phase 3A shadow.

**Fourth independent review** (narrow: the test-65 area). Verdict of its first pass: NOT PASS, two confirmed defects with one root cause: "new activity reopens a dismissed Situation" fired only for provider events, so a user merge that brought an open ask into a dismissed Situation produced a false CLEAR, and an unmerge of a Situation dismissed before the merge left it parked as in-flight (CHECKING) for good. Fix: user regrouping (merge, unmerge, split) counts as new activity, like an event, for both dismissals and deferrals. Pinned by tests 70-71. Ten other attacks in that area held (dismiss while pending, a second unreadable message after a read-and-dismiss cycle, calendar reopening, lease expiry / outage / reauth precedence, a throwing turn, split, party feedback, merge of an unreadable message).

**Second pass** (canvas-status fix and ask-omission guard together): area 1 PASS; area 2 NOT PASS, four confirmed findings. (i) The guard's exemption accepted "the model returned a commitment" even when the commitment was the other party's, so a question plus the counterpart's promise went quiet. (ii, iii) A possible ask was settled by ANY later self-authored event that reached the asker, including a calendar invite and a shared file. (iv) "Reached" was judged at organisation level, so mail to the asker's colleague settled the asker's possible ask. Fixes: the exemption requires an ask to the user or a commitment the user owns (plus the two narrow exceptions above); settlement requires a sent message with the asker as a recipient. Pinned by test 72. Nine other attacks held (answers-only, facts-only, empty-topic ask, the prior-ask exemption with a question present, confirm-then-new-indicator, dismiss-then-new-indicator, merge/split carrying the possible ask, defer and wake, no message words in durable state).

**Third pass** (re-verification of both areas after the fixes, with the two earlier attack suites re-run): NOT PASS, three findings. (i) "You will send the form" was treated as the sender's commitment language, and the model attributing a commitment to the sender excused it: "you will" is now a request of the user (`explicit_request`), and commitment language covers the first and third person only. (ii) The exact-recipient rule the fourth review set for possible asks had been left at organisation level for REAL asks, so the user's mail to the asker's colleague closed the asker's question: an answer now counts only if the asker themself is on the message (this retires the "reached by organisation" design limit). (iii) A deferred awareness Situation lost its deferral silently: an FYI arriving before the date dropped it to `watching`, and `wake()` after the date did the same. Now new activity that owes nothing leaves the deferral standing, and an elapsed deferral reads `needs_user` / `DEFER_ELAPSED` until the user defers again or dismisses (dismiss clears it). Pinned by test 73. The pre-analysis also gained the soft asks the reviewer listed as misses ("looking forward to hearing", "appreciate an update", "still don't have", "awaiting", "thoughts on", "any news") and a question mark before a closing quote. Twelve other attacks held.

**Fourth pass** (re-verification, all earlier attack suites re-run): NOT PASS, two findings. (i) A deferred Situation merged INTO another lost its "show me later": the deferral is a header field and stayed on the tombstone. A user merge now carries the absorbed Situation's deferral to the survivor (the earlier date wins). (ii) Pre-analysis ran on the pseudonymized text, and pseudonymization replaces a participant's first name wherever it occurs, so a teammate called "Will" turned "you will send" into "you PERSON_4 send" and the guard missed it. Pre-analysis now runs on the raw body (read and dropped; only indicator codes leave it) with the user's own names for the "addressed" check. Three observations were also closed: a question inside curly quotes counts; an ask with no topic in the closed vocabulary is settled by the user's reply to the asker or by `confirm_resolved` instead of staying open for ever; the fake provider compares the user's address case-insensitively, as the Gmail adapter does. Pinned by test 74.

**Fifth pass** (re-verification with all four earlier attack suites re-run): NOT PASS, two findings. (i) Moving pre-analysis to the raw body made the third-person commitment pattern dead (it matched `PERSON_n will`, and no token exists in raw text): "Marta will present the figures" went quiet. Commitment language now also matches a capitalised name followed by will / 'll / shall / promises to / commits to / is going to (pronouns and weekdays excluded). (ii) A deferral travelled through merge but not through split or unmerge, so the split-off or absorbed part went quiet at the date the user asked for. It now travels through all three. Pinned by test 75. Correction of record: Phase 2.5 was committed (`55f26bb`) on a mis-read of this pass's verdict; the fixes above were committed on top.

**Sixth pass**: area 1 (deferrals through merge, split, unmerge, wake) PASS; area 2 NOT PASS on one hole: a topic-less commitment the user owns was born "fulfilled" (`every` over an empty topic list), so "Sam will send the signed form" went quiet. It is now open until the user's message to the counterpart or `confirm_resolved`, like a topic-less ask. Pinned by test 76.

**Seventh pass**: NOT PASS on one root cause: with a third participant, a commitment the user owns took the first copied colleague as its counterpart, so mail to the colleague "fulfilled" a promise to the customer (and a real reply to the customer did not). The counterpart is now the message's author; when a teammate relays the promise, the external party on the message. Pinned by test 77.

**Eighth pass**: NOT PASS, two findings on the counterpart rule: with two external parties the counterpart was whichever was listed first, and it was frozen at derivation so a later confirmed class change did not re-judge it. Who is owed is now computed on read from the message's author and participants with current classes, as a set; fulfilment needs the user's reply to reach every party owed. Pinned by test 78.

**Ninth pass** (2026-10-03, all eight earlier attack suites re-run, 20 new attacks on the owed-set rule): **PASS**. No false quiet found. Observations left open: a note-to-self commitment closes on any later outbound mail; `replyTarget` still drafts to the stored first counterpart (fulfilment uses the read-time set), so a draft can be misdirected but the send cannot close the item; a robot on the owed set clears only by `confirm_resolved`.

Residual, by design: `defer` is accepted on a Situation whose only open item is a possible ask (it wakes back into `POSSIBLE_ASK`); a changed message revision is a new event, so its possible ask can appear beside the old one (noise direction only); commitment language from counterparts ("I will send the deck") is common, so the one-look rate will be high until the model names asks reliably. That rate is a Phase 3A metric.

This document stops here. Phase 3 has not been started.
