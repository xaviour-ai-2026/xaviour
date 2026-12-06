# Canonical client projection — contract v1 (web and iOS)

Status: **contract v1, implemented locally in vNext** (2026-10-05). Decisions locked by the owner on 2026-10-05:
`NONE` owner, not-understood → Decide, structured corrections, no model-written summaries. Nothing is wired to
production, `apps/web` or iOS. Code: `src/clientProjection.ts` (cards), `src/clientDetail.ts` (detail),
`src/liveNow.ts`, `src/corrections.ts`, `src/api/handler.ts` (API). Tests: `tests/projection.test.ts` (P1–P18),
`tests/shadow/projectionCorpus.test.ts` (C1–C4, frozen corpus).

One read model that every client renders the same way. It is computed on read from Xaviour's state, never stored
as truth, and never written by a model. Every field is one of these:
- a closed code;
- a date;
- a masked subject line;
- a phrase templated from codes.

No message body, excerpt, reference, amount or provider id (Gmail message or thread id) ever appears in it.

## Card: `SituationProjection` (version 1)

| Field | Meaning | Source |
|---|---|---|
| `projectionVersion` | `1` | constant |
| `situationId` | opaque Situation handle (`sit-N`); never a provider id | Situation store |
| `version` | the Situation's row version. **Decisions and corrections send it back; a stale one is refused (409).** | Situation store |
| `section` | `Today` / `Decide` / `Waiting` / `Tidy` (table below) | level + reason + owner |
| `attentionLevel` | `NEEDS_YOU` / `MUST_KNOW` / `NOT_FULLY_UNDERSTOOD` / `WATCHING` / `QUIET` | `explainAttention`, unchanged |
| `reasonCode` | closed attention reason, e.g. `NOTICE_ACTION`, `OWN_ADDRESS_UNPROVEN` | `explainAttention` |
| `title` | subject line. For a notice card it is the subject of the open notice that sets the level. Addresses, amounts and digit runs of 5+ are masked; at most 80 characters | event metadata |
| `reason` | one sentence templated from the reason code and derived counts | template |
| `currentState` | `Due 5 Oct · 2 messages · latest 4 Oct` | template |
| `party`, `relationshipLabel` | the latest message author who is not the user; else whom the user waits on. Machine mail shows the sending organisation | party graph |
| `nextMoveOwner` | `USER` / `OTHER` / `XAVIOUR` / `NONE` / `UNKNOWN` (table below) | reason code, **never a model** |
| `dueAt` | ISO day of a **CONFIRMED** deadline (both evidence readers agreed): the next one, else the last that passed (shown as "Was due"). Never one reader's date | evidence |
| `expiresAt` | only while the card is in Live Now: the stated expiry | Live Now |
| `freshness` | `{ sourceState: current / not_current / reconnect, asOf }`, the worst across the card's sources | source leases |
| `verifiedUntil` | the earliest live lease behind the card, or null when a source is not current | source leases |
| `preparedAction` | proposal id, version, context version, content hash, templated intent, Guardian verdict and codes, `executableNow`. **No draft text** | proposal store |
| `primaryAction`, `secondaryActions` | closed list: `review`, `see_context`, `acknowledge`, `confirm_settled`, `still_open`, `mark_read`, `defer`, `resolve_live`, each with a label and `via: decision / detail` | per reason (below) |
| `correctionOptions` | the corrections this card accepts now, each with a label | `correctionsFor` |
| `detailAvailable` | always true in v1 | — |
| `liveNow` | `{ kind, label, until, expiresAt, verifiedUntil }` or null | Live Now |
| `sources` | provenance only (`Gmail`, `Calendar`, …), never a link | events |
| `activity` | `{ messages, latestAt }` | events |

**Canvas header:**
- `status`: `CLEAR` / `NEEDS_YOU` / `MUST_KNOW` / `CHECKING` / `DEGRADED` / `DISCONNECTED`, the existing `canvas()` status, unchanged.
- `message`.
- `counts` per section, and `attention` counts per level.
- `sources`, each with its freshness.
- `presences`: Post, Relay, Chrono, Scribe, Circle, each dim / soft / bright / cannot_check.
- `liveNow`: the live items, soonest first. Empty means the Live Now area is hidden.
- `now`: the server's clock, which clients use for every relative time.

## Sections

| Section | What lands there | Levels |
|---|---|---|
| **Today** | Work the user owns now, plus consequential things to know (owner `NONE`), shown after the work | `NEEDS_YOU` with `OPEN_ASK`, `NOTICE_ACTION`, `EVIDENCE_ACTION`, `DEFER_DUE` or `USER_CLAIMED`; all `MUST_KNOW` |
| **Decide** | The user's judgment: <br>· confirm a suggested settlement<br>· check a send outcome<br>· a message Xaviour could not read<br>· a message carrying the user's address that no mailbox proves<br>· anything the user flagged<br>· a "may be asking" message | `NEEDS_YOU` with `CONFIRM_*`, `SEND_OUTCOME`, `READ_AWAITING_DISMISS`, `USER_FLAGGED` or `AUTHORSHIP_DENIED`; `NOT_FULLY_UNDERSTOOD` (`NOT_UNDERSTOOD`, `OWN_ADDRESS_UNPROVEN`) |
| **Waiting** | Xaviour follows it. The owner says whose move it is:<br>· `OTHER` (waiting on someone; "someone else owns this")<br>· `XAVIOUR` (a deferral to bring back, a send in flight)<br>· `NONE` (nothing owed now, still open) | all `WATCHING`; `NOT_FULLY_UNDERSTOOD` with `IN_FLIGHT` |
| **Tidy** | Quiet and handled: routine machine mail, the user's own mail, closed Situations. **Only `QUIET` lands here, and all `QUIET` lands here** | `QUIET` |
| **Live Now** | an overlay on a card, never a section (below) | — |

Two placements go beyond the brief's one-line definitions. Both are decided here and pinned by tests:
- **`MUST_KNOW` goes in Today, owner `NONE`.** It must stay visible and keep the canvas off CLEAR. Waiting would imply someone acts, Decide would imply a judgment, and Tidy would hide it.
- **`IN_FLIGHT` goes in Waiting, owner `XAVIOUR`.** Its level is "not fully understood" only so it can never be quiet. It is Xaviour finishing an approved send, not a question for the user.

## Ownership

| Owner | Meaning | Reasons |
|---|---|---|
| `USER` | the user owns the next move | open ask or commitment, act notice, body says act, due deferral, claimed, every Decide judgment except the two `UNKNOWN` ones |
| `OTHER` | someone else owns the next move and Xaviour tracks it | `WAITING_ON_OTHER`, `OWNED_BY_OTHER` |
| `XAVIOUR` | Xaviour will act: bring a deferral back, finish a send | `DEFERRED`, `IN_FLIGHT` |
| `NONE` | no actor needs to do anything now | must-know notices, acknowledged notices, nothing owed, all quiet |
| `UNKNOWN` | Xaviour cannot determine ownership safely | `NOT_UNDERSTOOD`, `OWN_ADDRESS_UNPROVEN` |

The mapping tables are typed as exhaustive over every attention reason, so adding a reason without placing it does not compile.

## Live Now (transient by construction)

Live Now reuses production's lifecycle semantics (`docs/contracts/live-now-lifecycle.md` on main, commit `0f14ef0`).

**Lifecycle fields, per item.** An item is keyed by Situation, kind and stated expiry, like a signal id in production:
- `expiresAt`: the stated expiry.
- `verifiedUntil`: the source lease, renewed only by a successful source read. It is revoked as soon as the item is no longer eligible.
- `resolvedAt`: the user's "Understood". Idempotent: the first time is kept, and a resolved item never comes back.

**When an item is live, and how it hides:**
- An item is live only while it is unresolved, verified and unexpired.
- A client hides it at `until`, the earlier of the two times, measured on the server clock (`header.now`), and then re-reads.

**Eligible in v1:**
- `deadline_soon`: an open (needs-you or must-know) Situation with a CONFIRMED deadline ending within 24 hours.
- `send_in_flight`: an approved send that is executing or being verified.

Security holds, one-time codes and travel changes need a stated expiry that the vNext evidence vocabulary does not read yet. Deadline days are UTC days in v1.

**Invariants:**
- Live Now never sets a level, section or owner.
- The canvas status does not read it, so it can never cause CLEAR.
- Resolving it leaves the card where it was.

## Structured corrections

The vocabulary is closed and never free text. The server accepts only the options the card offered, plus the card's `version`. Every correction is recorded as a content-free user event. None of them changes a relationship class, a trust rule, a sender's standing or what may be sent. Each speaks for one Situation, or one message, and nothing more.

| Correction | Label | Effect |
|---|---|---|
| `this_is_mine` | "This is mine" | Raises the card to Today (`USER_CLAIMED`, owner `USER`) until it is closed. |
| `this_is_mine` on an unproven own-address message | "I wrote this" | Records authorship of those messages. Their "from you, to you" asks are closed through the Decision API's existing `confirm_resolved`, the one thing `derive.ts` accepts for them, so the card closes into Tidy. A commitment in them becomes the user's own. The address stays unproven: a new message from it is judged afresh (P10). |
| `not_mine` | "Not mine" | Closes the card through the Decision API's `dismiss`, with all of dismiss's guards. |
| `not_mine` on an unproven own-address message | "I did not write this" | **More caution:** `AUTHORSHIP_DENIED`, needs you, Decide. |
| `someone_else_owns` | "Someone else owns this" | Moves the card to Waiting (`OWNED_BY_OTHER`, owner `OTHER`), only while the evidence is exactly what the user saw. Anything new is judged afresh (P9). A prepared reply is withdrawn, so it can no longer be approved (P16). |
| `already_handled` | "Already handled" | Decision API `dismiss`. |
| `not_important` | "Not important to me" | Feedback signal for this Situation, then `dismiss`. Nothing is learned that would hide a future notice (P12). |
| `xaviour_got_this_wrong` | "Xaviour got this wrong" (optional closed `aspect`: owner / importance / grouping / summary / other) | Raises the card to Decide (`USER_FLAGGED`), closed cards included. The flag holds through later turns until the user closes the card (P14). |

**Guards are never bypassed:**
- A message Xaviour could not read cannot be closed or lowered by a correction. The refusal is `READ_FIRST`. Until the user reads it, the card offers only "This is mine" and "Xaviour got this wrong", and "I've read it" (`mark_read`) stays its primary action (P15).
- A card with an unresolved send offers nothing.
- A stale `version` is refused with `STALE_VERSION`.

## API (`src/api/handler.ts`)

The session always comes from the caller's authentication, never from the request.

| Endpoint | Returns |
|---|---|
| `GET /api/vnext/situations[?section=…]` | header + compact cards. No body, no evidence, no draft text |
| `GET /api/vnext/situations/:id` | detail: the card, a timeline (handles, times, sources, masked subjects, understood / not understood / routine), evidence claims (predicate, value, status, basis; "who did it" predicates hidden), the verified state, open items as closed codes, people, calendar entries in the Situation, the prepared draft (from the ephemeral store, only here) and the correction options |
| `POST /api/vnext/situations/:id/decision` | `{ action, version, …params }`. A thin closed layer over the Decision API; every Decision API guard still runs, and `approve` / `edit` keep their proposal-version, context-version and hash checks |
| `POST /api/vnext/situations/:id/correction` | `{ correction, version, aspect? }` |

Status codes: 400 invalid, 401 no session, 404 unknown or another user's, 409 refused or stale. Unknown fields reject the request. `approve` and `edit` are accepted only while the card offers `review`.

**The local server (`src/api/server.ts`):**
- Answers only requests addressed to its own loopback host. Any other Host header gets 421, which blocks DNS rebinding.
- Accepts POSTs only as JSON from its own origin.

## Invariants every client must keep

1. Render what the projection says. No client computes a level, section or owner.
2. CLEAR only when the header says CLEAR.
3. Never store the projection as truth. Re-read it: levels change with the clock (deferrals, leases, Live Now).
4. No body text in any list. Draft text only inside an opened card.
5. Every decision and correction carries the card's `version`. A refused one is followed by a re-read.
6. Source is provenance, not navigation: v1 has no "open in Gmail" link.
7. Personalisation is presentation only. A user may arrange, compact or hide supporting widgets, or enter a Quiet View. They can never move, hide or collapse the attention surface:
   - the Today and Decide judgment decks;
   - "Worth knowing";
   - the Decide note;
   - Live Now.

   Arranging never changes the projection, a count, a section or the header status.
