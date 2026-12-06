/**
 * Orchestrator (Architecture v1, section 5): ordinary code, one bounded turn per trigger.
 * It is the only writer of Situation state. It picks capabilities from a fixed sequence, merges
 * their contributions, asks the Guardian for an advisory verdict, sets the state and writes a
 * content-free TurnRecord. It never calls a provider to change anything and never loops on a model:
 * replans are capped at two, after which the user decides.
 */
import { prepareReply, resolveParties, trackCommitments, understandEvent } from "./capabilities.ts";
import { derive, statedByUser, type Derived } from "./derive.ts";
import { isFirstContact } from "./engagement.ts";
import { check, lineHash } from "./guardian.ts";
import { VersionConflict } from "./situationStore.ts";
import { incidentHolds } from "./incident.ts";
import { marksOf, type Sys } from "./system.ts";
import type { Assessment, CapabilityRun, GuardianResult, Presence, Proposal, Situation, TurnRecord, XEvent } from "./types.ts";
import { HOUR, sha256 } from "./util.ts";

const MAX_REPLANS = 2;
type Target = Derived["openForUser"]["asks"][number] | Derived["openForUser"]["commitments"][number];

/** Drain accepted events in order: place each one, then run a turn on the Situation it landed in. */
export function processPending(sys: Sys): TurnRecord[] {
  const out: TurnRecord[] = [];
  for (let e = sys.log.nextPending(); e; e = sys.log.nextPending()) {
    // An event stays pending until its turn has completed. If a turn fails, the event is still
    // counted as unprocessed (the canvas shows CHECKING) and is not placed a second time on retry.
    const already = sys.correlator.situationOf(e.id);
    const placed = already ? null : sys.correlator.correlate(e, { tenantId: e.tenantId, userId: e.userId });
    out.push(runTurn(sys, already ?? placed!.situationId, `event:${e.type}:${placed ? `${placed.kind}:${placed.link.tier}` : "retry"}`));
    sys.log.markProcessed(e.id);
  }
  return out;
}

/** A turn that loses a write race is retried on fresh state, never forced. */
export function runTurn(sys: Sys, situationId: string, trigger: string, opts: { prepare?: boolean } = {}): TurnRecord {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return turnOnce(sys, situationId, trigger, attempt, opts.prepare ?? false); }
    catch (err) { if (!(err instanceof VersionConflict)) throw err; }
  }
  throw new Error(`turn on ${situationId} could not be applied after 3 attempts`);
}

/**
 * Is a send in one of this Situation's conversations still unresolved? Derived from the send ledger
 * on every turn, so it follows the conversation through merges and splits and clears itself once
 * the outcome is confirmed.
 */
export function holdOf(sys: Sys, events: XEvent[]): Situation["hold"] {
  // By conversation OR by the ask it was for: splitting the conversation away must not free the ask.
  const itemIds = new Set(events.flatMap((e) => sys.items.get(e.id)?.items ?? []).map((i) => i.id));
  const mine = sys.sends.filter((s) => s.targetIds.some((t) => itemIds.has(t)) || events.some((e) => e.providerRef.accountId === s.accountId && e.providerRef.containerId === s.containerId));
  if (mine.some((s) => s.status === "unknown")) return "EXECUTION_OUTCOME_UNKNOWN";
  return mine.some((s) => s.status === "executed" && !s.verified) ? "WRITEBACK_NOT_FOUND" : undefined;
}

/**
 * Wake Situations whose deferral has come due. A deferral must never outlive its date silently, in whatever state
 * new mail left the Situation meanwhile (reviews round 6 and 3A-C round 2).
 */
export function wake(sys: Sys): TurnRecord[] {
  return sys.store.all(sys.session).filter((s) => s.state !== "resolved" && s.state !== "merged" && !(s.state === "needs_user" && s.stateCause === "DEFER_ELAPSED")
    && s.deferredUntil && Date.parse(s.deferredUntil) <= sys.clock.nowMs()).map((s) => runTurn(sys, s.id, "timer:defer_elapsed"));
}

/** How long a Situation must be free of material change before the preparation policy drafts unprompted. */
export const STABLE_MS = 10 * 60_000;

/** The user opens a decision: this is the moment a draft is prepared, on the Situation as it is now. */
export function openDecision(sys: Sys, situationId: string): TurnRecord {
  return runTurn(sys, situationId, "user:open_decision", { prepare: true });
}

/** Controlled preparation policy: draft ahead of time only for Situations that have stopped changing. */
export function prepareStable(sys: Sys): TurnRecord[] {
  return sys.store.all(sys.session)
    .filter((s) => s.state === "needs_user" && s.stateCause === "DECISION_NEEDED" && sys.clock.nowMs() - Date.parse(s.contextChangedAt) >= STABLE_MS)
    .map((s) => runTurn(sys, s.id, "policy:stable", { prepare: true }));
}

/** Urgency, importance, risk and confidence are separate values and are never combined. */
function assess(sys: Sys, sit: Situation, d: Derived): Assessment {
  const soon = d.deadlines.some((x) => Date.parse(x.at) - sys.clock.nowMs() < 48 * HOUR);
  const stated = d.openForUser.asks.some((a) => a.dueBasis === "stated");
  const open = d.openForUser.asks.length + d.openForUser.commitments.length > 0;
  // A possible ask is unconfirmed: never more than medium, but never "low" either (that would read as quiet).
  const possible = d.openForUser.possibleAsks.length > 0;
  const classes = sit.parties.map((p) => p.cls);
  return {
    urgency: open && (soon || stated) ? "high" : open || possible ? "medium" : "low",
    importance: classes.includes("customer") ? "high" : classes.some((c) => c === "my_team" || c === "unknown_external") ? "medium" : "low",
    risk: sit.boundary === "internal" ? "low" : "high",
    confidence: Math.min(1, ...d.items.map((i) => i.confidence)),
  };
}

function presencesOf(sit: Situation, d: Derived): Presence[] {
  const p = new Set<Presence>(d.items.map((i) => i.presence));
  if (d.asks.length || d.commitments.length || d.possibleAsks.length) p.add("Scribe");
  if (sit.parties.some((x) => x.cls !== "self")) p.add("Circle");
  return [...p];
}

/**
 * What a reply may be prepared for now, shared with the client projection's `draft` (recovery 2026-11-05):
 *   open     owed items that no verified reply has addressed yet (one reply per ask);
 *   own      promises the user stated in a message of their own: kept by doing them, never by another email;
 *   fresh    asks from a first contact (src/engagement.ts): the user decides whether they deserve a reply, nothing is drafted;
 *   targets  the rest: what the drafter may answer.
 */
export function draftTargets(sys: Sys, situationId: string, d: Derived): { open: Target[]; own: Target[]; fresh: Target[]; targets: Target[] } {
  const covered = new Set(sys.sends.filter((s) => s.status === "executed" && s.verified).flatMap((s) => s.targetIds));
  const open: Target[] = [...d.openForUser.asks, ...d.openForUser.commitments].filter((x) => !covered.has(x.id));
  const own = open.filter((x) => statedByUser(sys.correlator, sys.graph, situationId, x));
  const fresh = open.filter((x) => !own.includes(x) && x.kind === "ask" && isFirstContact(sys, sys.log.get(x.eventId)));
  return { open, own, fresh, targets: open.filter((x) => !own.includes(x) && !fresh.includes(x)) };
}

/** Prepare a reply and run the advisory Guardian check, replanning at most twice. */
function prepareWithGuardian(sys: Sys, sit: Situation, d: Derived, targets: Target[], runs: CapabilityRun[], notes: string[]): { proposal?: Proposal; replans: number } {
  let replans = 0;
  const prior = sys.proposals.latest(sit.id);
  for (;;) {
    const { reply, run } = prepareReply(sys, d, targets);
    runs.push(run);
    if (!reply) { notes.push(`PREPARE:${run.outcome}`); return { replans }; }
    notes.push(...reply.notes);
    const last = sys.proposals.latest(sit.id);
    const proposal: Proposal = sys.proposals.add({
      id: prior?.id ?? last?.id ?? sys.ids.next("prop"), situationId: sit.id, version: (last?.version ?? 0) + 1,
      basedOnContextVersion: sit.contextVersion, action: reply.action, intent: reply.intent, anchorEventId: reply.anchorEventId, targetIds: reply.targetIds,
      acceptedTopics: reply.acceptedTopics, modelLineHashes: reply.body.split(/\n+|(?<=[.!?])\s+/).filter((l) => l.trim()).map(lineHash),
      contentHash: sha256(reply.body), contentLength: reply.body.length,
      citedFactIds: reply.citedFactIds, citedEvidence: reply.citedEvidence,
      origin: replans ? "replanned" : "prepared", guardian: { mode: "advisory", verdict: "PASS", reasons: [] },
      status: "presented", createdAt: sys.clock.now(),
    });
    sys.drafts.set(proposal, reply.body);
    const result: GuardianResult = check(sys, proposal, "advisory", reply.body);
    if (result.verdict === "REPLAN" && replans < MAX_REPLANS) {
      proposal.guardian = result; proposal.status = "withdrawn";
      replans++;
      notes.push(`REPLAN:${result.reasons.filter((r) => r.checkId !== "authority" && r.checkId !== "recipient_class").map((r) => r.code).join(",")}`);
      continue;
    }
    // Tell the user what was taken out, so the removal is visible and correctable.
    if (reply.withheld) result.reasons.push({ code: "INTERNAL_EVIDENCE_REMOVED", checkId: "disclosure", detail: "Internal-only detail was removed because a recipient is external." });
    proposal.guardian = result;
    return { proposal, replans };
  }
}

function turnOnce(sys: Sys, situationId: string, trigger: string, attempt: number, prepare: boolean): TurnRecord {
  const sit = sys.store.get(situationId);
  const versionIn = sit.version;
  const stateFrom = sit.state;
  const runs: CapabilityRun[] = [];
  const notes: string[] = [];
  let guardian: TurnRecord["guardian"];

  const record = (stateTo: Situation["state"], versionOut: number): TurnRecord => {
    const t: TurnRecord = { id: sys.ids.next("turn"), situationId, trigger, at: sys.clock.now(), versionIn, versionOut, contextVersion: sit.contextVersion, capabilities: runs, guardian, stateFrom, stateTo, notes, retries: attempt };
    sys.turns.push(t);
    return t;
  };
  if (sit.state === "merged") { notes.push("MERGED_TOMBSTONE"); return record("merged", versionIn); }

  // 1. Understand: only events not understood yet reach a model; the rest come from cache.
  const events = sys.correlator.eventsOf(sit.id);
  for (const e of events) { const r = understandEvent(sys, e); if (r.outcome !== "cached") runs.push(r); }
  runs.push(resolveParties(sys, sit, events));
  const d = derive(sys.correlator, sys.items, sys.graph, sit.id, marksOf(sys));
  runs.push(trackCommitments(d));
  sit.understanding = d.partial ? "partial" : "full";
  sit.presences = presencesOf(sit, d);
  sit.assessment = assess(sys, sit, d);
  sit.hold = holdOf(sys, events);

  // 2. A proposal built on an older context can no longer be approved.
  const latest = sys.proposals.latest(sit.id);
  if (latest && latest.status === "presented" && latest.basedOnContextVersion !== sit.contextVersion) { latest.status = "stale"; notes.push("PROPOSAL_STALE"); }

  // 3. Decide the state.
  const owed = d.openForUser.asks.length + d.openForUser.commitments.length > 0;
  // New activity reopens a dismissed (or deferred) Situation for real: the old decision no longer speaks for it.
  // "New activity" is a provider event OR a user regrouping (merge, unmerge, split) that changes what evidence the
  // Situation holds. A merge that brings an open ask into a dismissed Situation must not stay dismissed.
  // Learning (src/incident.ts): mail that is only more of an incident the user answered "It was me" to reopens nothing.
  // Asked on every new event and every regrouping, open card or closed: anything but the incident itself ends the answer.
  const regrouped = /^decision:(merge|unmerge|split)/.test(trigger);
  const held = (trigger.startsWith("event:") || regrouped) && incidentHolds(sys, sit.id, regrouped);
  const reopening = (trigger.startsWith("event:") && !(sit.resolution === "dismissed" && held)) || regrouped;
  if (reopening && sit.resolution === "dismissed") sit.resolution = undefined;
  // A deferral the user set: still running, or run out. It is honoured below unless work turns up, and when it
  // runs out it is shown, never dropped (fifth review: an elapsed or interrupted deferral went quiet).
  const deferActive = Boolean(sit.deferredUntil) && Date.parse(sit.deferredUntil!) > sys.clock.nowMs();
  const deferElapsed = Boolean(sit.deferredUntil) && !deferActive;
  if (sit.hold) {
    // Nothing new is prepared while an earlier send in this conversation is unresolved.
    if (latest && latest.status === "presented") { latest.status = "withdrawn"; notes.push("PROPOSAL_WITHDRAWN"); }
    sit.state = "needs_user"; sit.stateCause = sit.hold;
  } else if (sit.state === "deferred" && !reopening && deferActive) {
    notes.push("STILL_DEFERRED");
  } else if (sit.resolution === "dismissed" && !reopening) {
    notes.push("STAYS_DISMISSED");
  } else if (owed) {
    sit.kind = d.openForUser.asks.length ? "reply_owed" : "my_commitment";
    sit.resolution = undefined; sit.deferredUntil = undefined;
    let live = sys.proposals.latest(sit.id);
    let replans = 0;
    // One reply per ask: if everything still open was already the target of a verified reply, Xaviour does
    // not prepare another. The ask is still open, so the user is told; it is never shown as quiet.
    // A new reply is only ever for the items that have not had one. Already-answered asks are never re-targeted.
    // Nor for a promise the user stated in a message of their own: it is kept by doing it, not by another email
    // (a second reply to the user's own promise was prepared in the V4 e2e run, 26 Oct). It stays open and in front
    // of the user; only the draft is not offered. Nor for a first contact's ask: whether it deserves a reply is the
    // user's call (recovery 2026-11-05); it stays open, in Decide.
    const { open, fresh, targets } = draftTargets(sys, sit.id, d);
    const replied = targets.length === 0;
    if (replied && fresh.length > 0) {
      if (live?.status === "presented") live.status = "withdrawn";
      notes.push("FIRST_CONTACT_NO_DRAFT");
      sit.state = "needs_user"; sit.stateCause = "FIRST_CONTACT";
    } else if (replied && open.length > 0) {
      if (live?.status === "presented") live.status = "withdrawn";
      notes.push("OWN_PROMISE_NO_REPLY");
      sit.state = "needs_user"; sit.stateCause = "MY_COMMITMENT_OPEN";
    } else if (replied) {
      if (live?.status === "presented") live.status = "withdrawn";
      notes.push("REPLY_ALREADY_SENT");
      sit.state = "needs_user"; sit.stateCause = "REPLIED_ASK_STILL_OPEN";
    } else {
      // Drafting is on demand. A turn caused by an event only marks old work stale; the strong model runs
      // when the user opens the decision or the preparation policy judges the Situation settled.
      const hasLive = live && live.status === "presented";
      if (!hasLive && !prepare) { live = undefined; notes.push("DRAFT_ON_DEMAND"); sit.state = "needs_user"; sit.stateCause = "DECISION_NEEDED"; }
      else if (!hasLive) { const made = prepareWithGuardian(sys, sit, d, targets, runs, notes); live = made.proposal; replans = made.replans; if (!live) { sit.state = "needs_user"; sit.stateCause = "PREPARATION_UNAVAILABLE"; } }
      if (live) {
        guardian = { mode: "advisory", verdict: live.guardian.verdict, codes: live.guardian.reasons.map((r) => r.code), replans };
        sit.state = live.guardian.verdict === "PASS" ? "prepared" : "needs_user";
        sit.stateCause = live.guardian.verdict === "PASS" ? "PROPOSAL_READY" : `GUARDIAN_${live.guardian.verdict}`;
      }
    }
  } else if (d.suggested.asks.length || d.suggested.commitments.length) {
    // A model thinks someone else settled this. That is a suggestion: the user confirms it or says it is still open.
    if (latest && latest.status === "presented") { latest.status = "withdrawn"; notes.push("PROPOSAL_WITHDRAWN"); }
    sit.state = "needs_user"; sit.stateCause = "CONFIRM_RESOLVED"; notes.push("SUGGESTED_RESOLUTION_NEEDS_CONFIRMATION");
  } else if (d.openForUser.possibleAsks.length) {
    // Ask-omission guard: protected indicators were seen and the model named no ask. Nothing is drafted (there is no
    // ask to answer), but the Situation is not quiet until the user replies, confirms nothing is needed, or dismisses.
    if (latest && latest.status === "presented") { latest.status = "withdrawn"; notes.push("PROPOSAL_WITHDRAWN"); }
    sit.kind = "reply_owed"; sit.resolution = undefined; sit.deferredUntil = undefined;
    sit.state = "needs_user"; sit.stateCause = "POSSIBLE_ASK"; notes.push(`POSSIBLE_ASK:${[...new Set(d.openForUser.possibleAsks.flatMap((p) => p.indicators))].join("+")}`);
  } else if (d.openForUser.notices.length) {
    // A consequential automated notice: nothing to draft, and only the user closes it. What it asks of them is the
    // smallest useful obligation (attention boundary): a clearly required action ("act") puts it in front of the user
    // as needing them; anything else is still shown, as something to know, without claiming a decision. The level a
    // client reads is computed on read (src/attention.ts): the cause recorded here is a trace of this turn.
    if (latest && latest.status === "presented") { latest.status = "withdrawn"; notes.push("PROPOSAL_WITHDRAWN"); }
    sit.kind = "notice"; sit.resolution = undefined;
    const demands = d.openForUser.notices.map((n) => n.demand);
    // If every open notice has later good news about the same reference, the user is asked to confirm it, not to act.
    // The stored state of a must-know notice is "watching": a trace only; what a client reads is computed (attention.ts).
    const allHinted = d.openForUser.notices.every((n) => n.status === "conflicted");
    // A "show me later" that has run out is shown again as needing the user, whatever the notice asks (review round 4).
    // An elapsed "later" comes first, whatever the notices ask: the user asked to see this again (review rounds 4, 3A-C 1).
    if (deferElapsed) { sit.state = "needs_user"; sit.stateCause = "DEFER_ELAPSED"; }
    else if (demands.includes("act")) { sit.state = "needs_user"; sit.stateCause = allHinted ? "CONFIRM_NOTICE_SETTLED" : "CONSEQUENTIAL_NOTICE"; }
    else {
      // New consequential activity during a running deferral shows the Situation again (must know) and KEEPS the
      // user's date: if they acknowledge the notice, the deferral stands; when the date comes, wake() sees it
      // (review rounds 5 and 6). Showing it early only raises attention.
      if (deferActive) notes.push("DEFERRED_NOTICE_SHOWN");
      sit.state = "watching"; sit.stateCause = allHinted ? "NOTICE_SETTLEMENT_HINTED" : "NOTICE_MUST_KNOW";
    }
    notes.push(`NOTICE:${[...new Set(d.openForUser.notices.flatMap((n) => n.families))].join("+")}`);
  } else {
    if (latest && latest.status === "presented") { latest.status = "withdrawn"; notes.push("PROPOSAL_WITHDRAWN"); }
    // "I read it myself" is not "nothing is owed": it stays in front of the user until they dismiss it or reply.
    const readOnly = events.some((e) => sys.marks.readByUser.has(e.id) && !sys.marks.confirmedResolved.has(e.id));
    if (readOnly) {
      sit.state = "needs_user"; sit.stateCause = "READ_BY_YOU"; notes.push("READ_BY_USER_AWAITING_DISMISS");
    } else if (deferActive) {
      // New activity that owes nothing does not cancel what the user asked for: the deferral stands.
      sit.state = "deferred"; sit.stateCause = "USER_DEFERRED"; notes.push("STILL_DEFERRED");
    } else if (deferElapsed) {
      // "Show me this later" has come due. The user sees it again and decides; it is never dropped quietly.
      sit.state = "needs_user"; sit.stateCause = "DEFER_ELAPSED"; notes.push("DEFER_ELAPSED");
    } else if (d.notices.some((n) => n.families.length) && !d.everOwed) {
      // Notices the user has acknowledged: tracked, not in front of them.
      sit.state = "watching"; sit.kind = "notice"; sit.stateCause = "NOTICE_SETTLED";
    } else if (d.handedBack.length || d.askedBack.length) {
      // The user's later message asked them for something: the next move is theirs (derive.ts handedBack, askedBack:
      // the user answered and asked back, recovery 2026-11-05). Waiting, visible; their next message brings new items
      // and puts it back in front of the user if it owes them anything.
      sit.state = "watching"; sit.kind = "waiting_on_other"; sit.stateCause = d.handedBack.length ? "HANDED_BACK" : "ASKED_BACK"; notes.push("NEXT_MOVE_THEIRS");
    } else if (d.everOwed) {
      sit.state = "resolved";
      sit.resolution = d.asks.some((a) => a.status === "answered_by_user") || d.possibleAsks.some((p) => p.status === "answered_by_user") ? "by_user_action" : "resolved_elsewhere";
      sit.stateCause = d.answeredViaExecutor ? "ANSWERED_VIA_XAVIOUR" : sit.resolution === "by_user_action" ? "ANSWERED_BY_USER_ELSEWHERE" : "ANSWERED_BY_SOMEONE_ELSE";
    } else {
      sit.state = "watching"; sit.kind = d.waitingOnOthers.length ? "waiting_on_other" : "awareness"; sit.stateCause = "NOTHING_OWED";
    }
  }
  // 4. An event that could not be read is never allowed to look like quiet, unless the user closed the card on their
  // own word ("Done" on the Brief page, decision "close"); a new message reopens it as before (`reopening` above).
  if (sit.understanding === "partial" && !sit.hold && sit.resolution !== "dismissed") { sit.state = "needs_user"; sit.stateCause = "NOT_FULLY_UNDERSTOOD"; notes.push("NOT_FULLY_UNDERSTOOD"); }

  const saved = sys.store.save(sit, versionIn);
  return record(saved.state, saved.version);
}
