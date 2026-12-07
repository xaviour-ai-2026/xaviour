# Lumen integration: the native HTTP contract

How the Lumen browser shell talks to Xaviour with a scoped access token. Everything here is taken from the code
(`apps/web/server/identity/tokenScopes.ts`, `apps/web/server/vnext/http.ts`, `vnext/src/api/`). Where something has
not been confirmed it says so.

## 1. Get a token

In Xaviour: **Settings › Lumen › Create a token**. Choose "Read and act" or "Read only". The token is `xms_` followed
by exactly 43 letters, digits, dashes or underscores (`^xms_[A-Za-z0-9_-]{43}$`). It is shown once; Xaviour stores only its hash. It works for 30 days, then stops. Up to 5 tokens at a time. Revoke one in the same
place and it stops at once.

Store the token in the operating system's keychain. Never put it in a web view, a URL, a log or local storage.

## 2. How to call

- Base: `https://app.xaviour.ai`
- Header on every call: `Authorization: Bearer xms_…`
- **Call from Lumen's native process, not from web-view JavaScript.** The API serves no cross-origin access. A POST
  that carries an `Origin` header other than the app's own, or `Origin: null`, is refused with
  `403 {"error":"Cross-origin request refused."}`. A native client that sends no `Origin` and no `Sec-Fetch-Site`
  header passes.
- Every POST needs `Content-Type: application/json` and a JSON body (`{}` is fine), at most 64,000 bytes.
- Do not send cookies. If a browser session cookie and a token arrive together, the cookie wins.
- Responses are JSON with `cache-control: private, no-store`. There is no ETag.

### Answers every route can give

| Status | Body | Meaning | What Lumen should do |
|---|---|---|---|
| 401 | `{"error":"No session."}` | Token missing, wrong, expired or revoked | Stop, show "Reconnect Xaviour" |
| 403 | `{"error":"insufficient_scope"}` | The token is valid but may not use this route | Do not retry |
| 404 | `{"error":"not_found"}` | Feature not switched on for this account, or unknown path | Hide that part of the UI |
| 409 | `{"error":"Not connected","reconnectRequired":true}` | Google access has lapsed | Show "Open Xaviour to reconnect Google" |
| 415 / 413 / 400 | `{"error":"invalid_request","reasons":[…]}` | Wrong content type, body too large, bad JSON or field | Fix the request |
| 429 | `{"error":"rate_limited",…}` + `Retry-After: 60` | Over 240 requests a minute (enforced only while the beta-onboarding switch is on) | Wait for `Retry-After` |
| 500 | (shape not confirmed) | Server fault | Back off, retry later |

## 3. What a token can reach

Anything not in this table needs a full sign-in and answers 403 to a token.

| Scope | Method and path | Purpose |
|---|---|---|
| read | `GET /api/vnext/situations` | The Brief: header plus all cards |
| read | `GET /api/vnext/situations/{id}` | One card in full |
| read | `GET /api/vnext/day` | Today's and tomorrow's calendar |
| read | `GET /api/vnext/people` | People and their open threads |
| read | `GET /api/vnext/history` | What was decided, newest first |
| read | `GET /api/vnext/memory` | The "leave this out" rules Xaviour has learned |
| read | `POST /api/vnext/ask` | Ask a question, answered from the cards |
| act | `POST /api/vnext/situations/{id}/decision` | Decide on a card (never a send) |
| act | `POST /api/vnext/situations/{id}/correction` | Tell Xaviour it got a card wrong or right |
| act | `POST /api/vnext/sync` | Ask for a fresh Gmail read |
| act | `POST /api/vnext/memory/{id}/forget`, `…/pause` | Forget or pause a learned rule |

Other `act` routes exist (`insight`, `rewrite`, `revise`, `suggested-reply`, `story`, `compose`, `offer`,
`tidy/archive-sender`); Lumen's pill and orbit do not need them. `story` is a GET but sits in the `act` group, so a
read-only token cannot use it.

**Say this plainly to the user:** a "Read and act" token does more than mark things done. It can also postpone a
card, correct it, start a Gmail read, forget or pause a learned rule, change a draft's text, ask the model for an
insight (which spends the owner's daily model limit) and archive a sender's mail. It can never send.

**One-account features.** Some things exist only for accounts that have the Brief page switched on (today: the
pilot owner only). For every other account:
- cards carry no `brief` object (section 4), so build sentences from `title`, `reason` and `attentionLevel`;
- `acknowledge` with `close: true`, and the `insight` and `story` routes, answer `404 {"error":"not_found"}`.
  Treat that 404 as "not available for this account", not as a fault to retry.

**Deliberately closed to every token:** sending of any kind, the full original email (`…/source/…`), Ask over Gmail
(`/api/vnext/ask/gmail`), sign-in codes (`…/code`), consent, calibration reads, the two Gmail consent switches, and
the token routes themselves.

## 4. Routes

### GET /api/vnext/situations

Optional `?section=Today|Decide|Waiting|Tidy`. Answers `{ header, situations: [...] , sync, … }`.

`header` (drives the top pill):
- `status`: `CLEAR | NEEDS_YOU | MUST_KNOW | CHECKING | DEGRADED | DISCONNECTED`
- `message`: one plain line for that status
- `counts`: cards per section; `attention`: cards per attention level
- `liveNow[]`: time-bound items happening now (booking, delivery and similar)
- `now`, `projectionVersion`, `sources[{source,state,asOf}]`

`sync` (freshness): `state` (`idle | checking | degraded | reconnect`), `checkedAt`, `lastError`, `firstRead`,
`progress` (or null), `backfillComplete`.

Each card in `situations` (fields a UI needs; there are others):
- `situationId` (matches `^[a-z]+-\d{1,9}$`), `version` (integer; send it back with every decision)
- `section`, `attentionLevel`, `reasonCode`
- `title`, `reason`, `currentState`, `relationshipLabel`, `recommendation{move,approve,note}`
- `party{display,kind,initials,ref?}`, `nextMoveOwner`, `waiting`
- `dueAt`, `expiresAt`, `freshness{sourceState,asOf}`, `activity{messages,latestAt}`
- `primaryAction`, `secondaryActions[]`: each `{action,label,via}` where `via` is `"decision"` or `"detail"`
- `correctionOptions[{correction,label,aspects?}]`
- `preparedAction` (or null), `draft{state,why}`
- `candidateSection`: `NOW | DECIDE | WAITING | WORTH_KNOWING | HANDLED` (`HANDLED` = closed)
- `ownerRepliedLast: true` (only when set): the owner wrote last, so the card is waiting on someone else
- `vip: true` (only when set): from a person the owner said should never wait
- `attentionLevel`: `NEEDS_YOU | MUST_KNOW | NOT_FULLY_UNDERSTOOD | WATCHING | QUIET`
- `brief` (Brief-page accounts only; may be null when no message of the card was read): closed codes, never free
  text. `tier` (`needs_owner`, `worth_knowing`, …), `kind` (for example `payment_or_invoice`, `invitation`,
  `message_from_a_person`), `action` (`pay`, `respond_or_act`, `verify_or_decide`, `none`), `deadline`
  (`YYYY-MM-DD…` or null), `consequence` (`service_or_access_loss`, `financial_or_legal`, `a_person_is_waiting`,
  `missed_opportunity_only`, `none`), `stakes`, `confidence` (`clear | likely | guess`), `timelyKind`,
  `timelyMoment`, and `likely{at,title,eventId}` when a later email probably settles the card.

There is no `cards` key; the list is always `situations`.

**Do not read an empty list as "all clear".** Check `header.status` and `sync.state` first: while they say
`CHECKING`, `DEGRADED` or `DISCONNECTED` (or `checking` / `degraded` / `reconnect`), say so instead.

**Size.** The reply holds every card, so it grows with the mailbox: a Brief with about a thousand cards can reach
megabytes (not measured exactly). A client with a size limit must treat an over-limit reply as a failure, never
as an empty Brief.

Offer only the actions the card lists. An action the card does not list is refused (`NOT_OFFERED`).

Note: this read itself starts a Gmail refresh when the last one is older than 5 minutes.

### GET /api/vnext/situations/{id}

Answers `{ situation, timeline[], evidence[], verifiedState, open[], people[], calendar{connected,events}, prepared }`.
`timeline` entries are `{handle,at,source,direction,from,title,read}`: summaries, not the original email text.
Unknown id: `404 {"error":"not_found","reasons":["SITUATION"]}`.

The first open of a card that waits on the owner may write a prepared reply with the model. It can be slow and it
counts against the owner's daily model limit. Open a card when the user asks for it, not for every card in a loop.

### GET /api/vnext/day

`{ today: [...], tomorrow: [...] }`, events `{title,start,end,allDay,location,link?}`. Adds
`"calendar":"not_connected"` when Calendar was never granted. `?date=YYYY-MM-DD` answers `{offset,events}`.

### GET /api/vnext/people, /history, /memory

- people: `{ ready, people: [{address,name,replies,usualHours,ref,threads:[{situationId,title,latestAt,open}]}] }`
- history: `{ durable, history: [{at,kind,action,situationId,title,who,status?,reason?}] }`, newest first
- memory: `{ rules: [{id,senderDomain,kind,paused}] }`

### POST /api/vnext/ask

Body `{ "question": "1 to 500 characters", "situationId"?: "…" }`.
Answers `{ intent, text, cards: [{situationId,title,line}], followUps?, limitation?, … }`.

### POST /api/vnext/situations/{id}/decision

Body: `{ "action": "…", "version": <the card's version>, …only that action's own fields }`. Any extra field is
refused (`400 … "UNKNOWN_FIELD:<name>"`).

| action | extra fields | available to a token |
|---|---|---|
| `acknowledge` | optional `close: true` ("Done": closes any card) | yes; `close` only on Brief-page accounts, else 404 |
| `defer` | `until`: an ISO time in the future, at most 30 days ahead (else `400 invalid_decision`, `UNTIL`) | yes |
| `confirm_settled`, `still_open`, `mark_read`, `resolve_live` | none | yes |
| `edit` | `proposalId, proposalVersion, contextVersion, body` | yes (changes the draft text only) |
| `approve` | `proposalId, proposalVersion, contextVersion, contentHash` | **no: this is the send** |

Success: `200 { result: { ok: true, status, detail? }, situation }`. Replace your copy of the card with `situation`.

Refusals: `409 { "error":"refused", "reasons":[…], "currentVersion" }` with one of `STALE_VERSION`, `NOT_OFFERED`,
`CANNOT_DISMISS_UNRESOLVED`, `SEND_IN_FLIGHT`, `NOTHING_TO_DO`, `NOT_LIVE`. On `STALE_VERSION`, read the card again
and let the user decide again; do not resend blindly.

**Sending with a token is refused in two places:**
- `approve` on this route answers `409 { "error":"refused", "reasons":["SENDS_DISABLED"], … }`.
- The send routes themselves (`/api/vnext/compose/send`, `compose/prepare`, `…/reply-draft`, `…/follow-up`,
  `tidy/unsubscribe`) answer `403 {"error":"insufficient_scope"}`.

For anything that sends, open the card in Xaviour and let the owner approve there.

### POST /api/vnext/situations/{id}/correction

Body `{ "correction": "…", "version": <int>, "aspect"?: "…" }`. Send only a value the card's `correctionOptions`
lists. Success `200 { result, situation }`; refusals as for decisions (`409 refused`).

### POST /api/vnext/sync

Body `{}`. Always `200 { sync }`. A fresh read starts only if the last one is over 60 seconds old and none is
running; otherwise you get the current state back.

### POST /api/vnext/memory/{id}/forget and /pause

Forget: any body, `200 {"ok":true}`. Pause: body `{"paused": true|false}`, `200 {"ok":true,"paused":…}`.

## 5. Recommended lifecycle for the pill and orbit

1. **Start:** `GET /api/vnext/situations`. Draw the pill from `header.status`, `header.message` and `header.counts`;
   draw the orbit from the cards. On 401 show "Reconnect Xaviour" and stop polling.
2. **Poll:** the same call every 60 seconds while Lumen is in front, every 5 minutes in the background, and at once
   when Lumen comes to the front. There is no cheap "has anything changed" call: compare each card's `version` and
   `header.sync.checkedAt` with what you hold. The server reads Gmail by itself about every 15 minutes, and a poll
   older than 5 minutes triggers a read, so faster polling does not bring mail sooner.
3. **While `sync.state` is `checking`:** poll every 5 seconds for at most a minute, then fall back to the normal pace.
4. **Open a card:** `GET /api/vnext/situations/{id}` only when the user opens it.
5. **Act:** send the decision with the card's current `version`. On 200 replace the card with the returned
   `situation`. On `409 STALE_VERSION` re-read and show the card again.
6. **Refresh button:** `POST /api/vnext/sync`, then step 3.
7. **Anything that sends, or the original email:** open `https://app.xaviour.ai/dock` in a normal top-level view,
   where the owner is signed in with Google.
8. **Stay under the limit:** 240 requests a minute per user; on 429 wait for `Retry-After`.
9. **Before day 30:** the token list in Settings shows the expiry. A 401 after a long quiet period means the token
   has expired: ask the owner to make a new one.

## 6. Check a new token (run in a terminal, token in the keychain or an env variable, never in a file)

```bash
curl -s -o /dev/null -w "read  %{http_code}\n" -H "Authorization: Bearer $XMS" https://app.xaviour.ai/api/vnext/situations
curl -s -o /dev/null -w "send  %{http_code}\n" -X POST -H "Authorization: Bearer $XMS" -H "Content-Type: application/json" -d '{}' https://app.xaviour.ai/api/vnext/compose/send
```

Expected: `read 200`, `send 403`.

## 7. Not confirmed yet

- A real call from Lumen against production.
- The byte size of a large real Brief reply.
- The body of a 500 answer, and what `ask` answers when the daily model limit is reached.
- `GET /api/mobile/auth/session` is listed for tokens in the code but is of no use to Lumen; do not depend on it.
