/**
 * Decision API (Architecture v1, sections 11.4, 12, 22; amendments A1 and A3).
 * Clients submit a decision. They never submit an origin or an authority claim: the payload has
 * no such field and any unknown field rejects the whole request.
 * Human origin is established here, by the server, only when the authenticated session user
 * decides on a proposal whose id, version, context version and content hash all match and the
 * authoritative Guardian check passes. Only then does this module create the human-origin send
 * on the Executor. Freshness fails closed: approval cannot override SOURCE_NOT_FRESH.
 * Every check runs again on a retry; the only shortcut is replaying a send that already reached
 * the provider, which the Executor answers from its idempotency record without sending again.
 */
import { ProviderUnavailable } from "./fakeProvider.ts";
import { isBounce } from "./attention.ts";
import { check, NOT_OVERRIDABLE } from "./guardian.ts";
import { derive } from "./derive.ts";
import { holdOf, openDecision, processPending, runTurn } from "./orchestrator.ts";
import { marksOf, sync, type Sys } from "./system.ts";
import { isInternal } from "./trust.ts";
import type { DecisionRecord, Proposal, RelationshipClass, SendRecord, Session, Situation, TurnRecord } from "./types.ts";
import { HOUR, sha256 } from "./util.ts";

/** Allowed fields per decision kind. A Map, so that "constructor" or "__proto__" is simply an unknown kind. */
const FIELDS = new Map<string, string[]>([
  ["approve", ["kind", "situationId", "proposalId", "proposalVersion", "contextVersion", "contentHash"]],
  ["edit", ["kind", "situationId", "proposalId", "proposalVersion", "contextVersion", "body"]],
  ["defer", ["kind", "situationId", "until"]],
  ["dismiss", ["kind", "situationId"]],
  // The Brief page's "Done" on a card with no closing button of its own (src/api/handler.ts, `close`).
  ["close", ["kind", "situationId"]],
  ["split", ["kind", "situationId", "eventId"]],
  ["merge", ["kind", "situationId", "otherSituationId"]],
  ["unmerge", ["kind", "situationId", "mergeId"]],
  ["feedback", ["kind", "situationId", "signal", "partyId"]],
  ["confirm_resolved", ["kind", "situationId", "itemId"]],
  ["still_open", ["kind", "situationId", "itemId"]],
  ["correct_fact", ["kind", "situationId", "factId"]],
  ["confirm_trust_change", ["kind", "situationId", "elevationId", "acknowledge"]],
  ["mark_read", ["kind", "situationId", "eventId"]],
]);
/** The exact phrase a client must send back to apply a trust elevation. It names the consequence. */
export const TRUST_ACK = "I_UNDERSTAND_INTERNAL_INFORMATION_MAY_BE_SHARED_WITH_THIS_PERSON";
const ELEVATION_TTL_MS = 10 * 60_000;
/** Feedback signals are a closed list. The first three set a relationship class with the user's authority. */
const FEEDBACK = new Map<string, RelationshipClass | null>([
  ["this_is_external", "unknown_external"], ["this_is_my_team", "my_team"], ["this_is_my_company", "my_company"], ["this_is_a_customer", "customer"],
  ["too_noisy", null], ["not_important", null], ["always_show", null],
]);
const MAX_DEFER_MS = 30 * 24 * HOUR;

type Refusal = "unauthenticated" | "invalid_decision" | "not_found" | "refused";
export type DecisionResult =
  | { ok: true; status: string; detail?: Record<string, unknown> }
  | { ok: false; error: Refusal; reasons: string[]; current?: { proposalVersion: number; contextVersion: number; contentHash: string } };

const refuse = (error: Refusal, reasons: string[], current?: Proposal, sit?: Situation): DecisionResult =>
  ({ ok: false, error, reasons, current: current && sit ? { proposalVersion: current.version, contextVersion: sit.contextVersion, contentHash: current.contentHash } : undefined });

/** Record a user action as an event (closed-vocabulary descriptor only), so feedback is part of one history. */
export function recordUserEvent(sys: Sys, type: "user.decision" | "user.feedback", situationId: string, descriptor: Record<string, string | number | boolean>): void {
  sys.log.ingest({
    tenantId: sys.session.tenantId, userId: sys.session.userId, source: "user", type,
    providerRef: { connector: "user", accountId: "-", objectId: sys.ids.next("ua"), containerId: situationId, revision: "1" },
    occurredAt: sys.clock.now(),
    meta: { author: sys.provider.selfIdentity, participants: [], title: `${type}:${String(descriptor.kind)}`, tokens: [], links: [], attachmentNames: [], descriptor },
  }, { alreadyProcessed: true });
}

export function decisionTurn(sys: Sys, sit: Situation, trigger: string, stateFrom: Situation["state"], notes: string[], guardian?: TurnRecord["guardian"]): void {
  const now = sys.store.get(sit.id);
  sys.turns.push({ id: sys.ids.next("turn"), situationId: sit.id, trigger, at: sys.clock.now(), versionIn: sit.version, versionOut: now.version, contextVersion: now.contextVersion, capabilities: [], guardian, stateFrom, stateTo: now.state, notes, retries: 0 });
}

export function setState(sys: Sys, id: string, change: (s: Situation) => void): Situation {
  const s = sys.store.get(id);
  change(s);
  return sys.store.save(s, s.version);
}

const owned = (sys: Sys, session: Session, id: unknown): Situation | null => {
  if (typeof id !== "string" || !sys.store.has(id)) return null;
  const s = sys.store.get(id);
  // A Situation owned by someone else looks exactly like one that does not exist.
  return s.tenantId === session.tenantId && s.userId === session.userId ? s : null;
};

export function decide(sys: Sys, session: Session | null, payload: unknown): DecisionResult {
  // Who is deciding comes from the authenticated session and nowhere else.
  if (!session) return refuse("unauthenticated", ["NO_SESSION"]);
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return refuse("invalid_decision", ["NOT_AN_OBJECT"]);
  const p = payload as Record<string, unknown>;
  const allowed = typeof p.kind === "string" ? FIELDS.get(p.kind) : undefined;
  if (!allowed) return refuse("invalid_decision", ["UNKNOWN_KIND"]);
  // Strict: an extra field such as origin, authority or confirmed is an error, not something to ignore quietly.
  const extra = Object.keys(p).filter((k) => !allowed.includes(k));
  if (extra.length) return refuse("invalid_decision", extra.map((k) => `UNKNOWN_FIELD:${k}`));

  const sit = owned(sys, session, p.situationId);
  if (!sit) return refuse("not_found", ["SITUATION"]);
  if (sit.state === "merged") return refuse("refused", ["SITUATION_MERGED"]);

  switch (p.kind) {
    case "approve": return approve(sys, session, sit, p);
    case "edit": return edit(sys, sit, p);
    case "defer": {
      const until = typeof p.until === "string" ? Date.parse(p.until) : NaN;
      if (!(until > sys.clock.nowMs() && until <= sys.clock.nowMs() + MAX_DEFER_MS)) return refuse("invalid_decision", ["UNTIL"]);
      // "Later" is for things that are understood and settled enough to wait. An unresolved send or an unread message is not.
      if (sit.hold || sit.understanding === "partial") return refuse("refused", ["CANNOT_DEFER_UNRESOLVED"]);
      setState(sys, sit.id, (s) => { s.state = "deferred"; s.stateCause = "USER_DEFERRED"; s.deferredUntil = new Date(until).toISOString(); });
      recordUserEvent(sys, "user.decision", sit.id, { kind: "defer" });
      decisionTurn(sys, sit, "decision:defer", sit.state, []);
      return { ok: true, status: "deferred" };
    }
    // "close" (owner's ask, 16 Nov 2026): the user's explicit Done from the Brief page closes the card as dismiss does,
    // also when Xaviour could not read every message of it (the user has read it themselves). A send whose outcome is
    // unknown still has to be answered first (it may have gone out), and a send in flight cannot be closed.
    case "dismiss": case "close": {
      if (sit.hold) return refuse("refused", ["CANNOT_DISMISS_UNRESOLVED"]);
      if (p.kind === "close" && (sit.state === "acting" || sit.state === "verifying")) return refuse("refused", ["SEND_IN_FLIGHT"]);
      if (p.kind === "dismiss" && sit.understanding === "partial") return refuse("refused", ["CANNOT_DISMISS_UNRESOLVED"]);
      const latest = sys.proposals.latest(sit.id);
      if (latest?.status === "presented") latest.status = "withdrawn";
      // Dismissing settles any message the user said they read themselves, and any possible ask (the user looked and
      // decided nothing is needed). A NEW message arriving later is judged afresh: these marks are per item.
      sys.correlator.eventsOf(sit.id).filter((e) => sys.marks.readByUser.has(e.id)).forEach((e) => sys.marks.confirmedResolved.add(e.id));
      const open = derive(sys.correlator, sys.items, sys.graph, sit.id, marksOf(sys)).openForUser;
      // ... and any open notice: the user has seen it. A NEW notice arriving later is judged on its own.
      [...open.possibleAsks, ...open.notices].forEach((p) => sys.marks.confirmedResolved.add(p.id));
      // Reconciliation: the user's word on a bounce of their message, which may carry no notice item (attention.ts).
      if (sys.reconcile) sys.correlator.eventsOf(sit.id).filter((e) => isBounce(sys, e)).forEach((e) => sys.marks.confirmedResolved.add(e.id));
      setState(sys, sit.id, (s) => { s.state = "resolved"; s.resolution = "dismissed"; s.stateCause = "USER_DISMISSED"; s.deferredUntil = undefined; });
      recordUserEvent(sys, "user.decision", sit.id, { kind: "dismiss" });
      decisionTurn(sys, sit, "decision:dismiss", sit.state, []);
      return { ok: true, status: "dismissed" };
    }
    case "split": {
      if (typeof p.eventId !== "string" || sys.correlator.situationOf(p.eventId) !== sit.id) return refuse("not_found", ["EVENT"]);
      if (sys.correlator.activeLinks(sit.id).length < 2) return refuse("refused", ["NOTHING_TO_SPLIT"]);
      const created = sys.correlator.split(sit.id, p.eventId, `user:${session.userId}`, session);
      // "Show me later" travels with the evidence (seventh review): the split-off part keeps the deferral too.
      if (sit.deferredUntil) setState(sys, created, (s) => { s.deferredUntil = sit.deferredUntil; });
      recordUserEvent(sys, "user.feedback", sit.id, { kind: "split" });
      runTurn(sys, sit.id, "decision:split"); runTurn(sys, created, "decision:split:new");
      return { ok: true, status: "split", detail: { newSituationId: created } };
    }
    case "merge": {
      const other = owned(sys, session, p.otherSituationId);
      if (!other) return refuse("not_found", ["SITUATION"]);
      if (other.id === sit.id || other.state === "merged") return refuse("refused", ["CANNOT_MERGE"]);
      const rec = sys.correlator.merge(sit.id, other.id, `user:${session.userId}`, "user_merge");
      // "Show me later" travels with the evidence (sixth review): a deferral set on the absorbed Situation is not
      // lost on its tombstone. The survivor keeps the earlier of the two dates.
      if (other.deferredUntil && (!sit.deferredUntil || other.deferredUntil < sit.deferredUntil)) setState(sys, sit.id, (s) => { s.deferredUntil = other.deferredUntil; });
      recordUserEvent(sys, "user.feedback", sit.id, { kind: "merge" });
      runTurn(sys, sit.id, "decision:merge");
      return { ok: true, status: "merged", detail: { mergeId: rec.id } };
    }
    case "unmerge": {
      // Scoped: the merge must be one that absorbed something into THIS Situation, and still be in effect.
      const rec = sys.correlator.merges.find((m) => m.id === p.mergeId && m.survivorId === sit.id && !m.undoneAt);
      if (!rec) return refuse("not_found", ["MERGE"]);
      sys.correlator.unmerge(rec.id);
      // A deferral set on the merged whole covers both halves after the unmerge.
      if (sit.deferredUntil) setState(sys, rec.absorbedId, (s) => { s.deferredUntil = s.deferredUntil && s.deferredUntil < sit.deferredUntil! ? s.deferredUntil : sit.deferredUntil; });
      recordUserEvent(sys, "user.feedback", sit.id, { kind: "unmerge" });
      runTurn(sys, rec.survivorId, "decision:unmerge"); runTurn(sys, rec.absorbedId, "decision:unmerge");
      return { ok: true, status: "unmerged" };
    }
    case "confirm_trust_change": {
      const e = sys.elevations.find((x) => x.id === p.elevationId && x.tenantId === session.tenantId && x.userId === session.userId);
      if (!e || e.appliedAt) return refuse("not_found", ["ELEVATION"]);
      if (Date.parse(e.expiresAt) <= sys.clock.nowMs()) return refuse("refused", ["ELEVATION_EXPIRED"]);
      if (p.acknowledge !== TRUST_ACK) return refuse("refused", ["ACKNOWLEDGEMENT_REQUIRED"]);
      if (sys.graph.classOf(e.partyId) !== e.from || !sit.parties.some((x) => x.partyId === e.partyId)) return refuse("refused", ["ELEVATION_NO_LONGER_APPLIES"]);
      sys.graph.claim(e.partyId, e.to, "user_confirmed");
      e.appliedAt = sys.clock.now();
      recordUserEvent(sys, "user.feedback", sit.id, { kind: "trust_change_confirmed", to: e.to });
      // Everything prepared for this person was prepared under the old class: it must all be redone.
      for (const s of sys.store.all(session).filter((s) => s.state !== "merged" && s.parties.some((x) => x.partyId === e.partyId))) { sys.store.bumpContext(s.id); runTurn(sys, s.id, "decision:trust_change"); }
      return { ok: true, status: "trust_changed" };
    }
    case "confirm_resolved": case "still_open": {
      const d = derive(sys.correlator, sys.items, sys.graph, sit.id, marksOf(sys));
      // A possible ask can be confirmed as "nothing needed" by the user. It has no model reading to reject, so
      // "still_open" does not apply to it: it is already open.
      const possible = p.kind === "confirm_resolved" ? [...d.openForUser.possibleAsks, ...d.openForUser.notices].find((x) => x.id === p.itemId) : undefined;
      // An ask with no topic can only be closed by the user's word or their reply: "confirm_resolved" is that word.
      const self = sys.graph.selfId();
      const topicless = p.kind === "confirm_resolved" ? [...d.openForUser.asks, ...d.openForUser.commitments].find((x) => x.id === p.itemId && (x.topics.length === 0 || (x.kind === "ask" && x.from === self && x.to === self))) : undefined;
      // Phase 3G: what the user is waiting on ("they already replied") closes on their word too.
      const waited = p.kind === "confirm_resolved" ? d.waitingOnOthers.find((x) => x.id === p.itemId) : undefined;
      if (waited && (sit.hold || sit.understanding === "partial")) return refuse("refused", ["CANNOT_RESOLVE_UNRESOLVED"]); // security review 3G: like dismiss
      const item = possible ?? topicless ?? waited ?? [...d.suggested.asks, ...d.suggested.commitments].find((x) => x.id === p.itemId);
      if (!item) return refuse("not_found", ["ITEM"]);
      if (p.kind === "confirm_resolved") sys.marks.confirmedResolved.add(item.id);
      else {
        // The user says the other person's message did not settle it: those answers stop counting for this item.
        const self = sys.graph.selfId();
        d.items.filter((i) => i.kind === "answer" && i.by !== self).forEach((a) => sys.marks.ignoredAnswers.add(`${item.id}|${a.id}`));
        sys.store.bumpContext(sit.id);
      }
      recordUserEvent(sys, "user.feedback", sit.id, { kind: p.kind });
      runTurn(sys, sit.id, `decision:${p.kind}`);
      return { ok: true, status: p.kind === "confirm_resolved" ? "resolved_confirmed" : "reopened" };
    }
    case "mark_read": {
      // The exit from "Xaviour could not understand this message": the user has read it themselves.
      if (typeof p.eventId !== "string" || sys.correlator.situationOf(p.eventId) !== sit.id) return refuse("not_found", ["EVENT"]);
      if (sys.items.get(p.eventId)?.outcome !== "cannot_decide") return refuse("refused", ["ALREADY_UNDERSTOOD"]);
      sys.marks.readByUser.add(p.eventId);
      recordUserEvent(sys, "user.feedback", sit.id, { kind: "mark_read" });
      runTurn(sys, sit.id, "decision:mark_read");
      return { ok: true, status: "marked_read" };
    }
    case "correct_fact": {
      // Derived facts are user-correctable: a fact the user rejects stops being used, and prepared work is redone.
      const d = derive(sys.correlator, sys.items, sys.graph, sit.id, marksOf(sys));
      const fact = d.facts.find((f) => f.id === p.factId);
      if (!fact) return refuse("not_found", ["FACT"]);
      sys.marks.retractedFacts.add(fact.id);
      sys.store.bumpContext(sit.id);
      recordUserEvent(sys, "user.feedback", sit.id, { kind: "correct_fact" });
      runTurn(sys, sit.id, "decision:correct_fact");
      return { ok: true, status: "fact_retracted" };
    }
    default: {
      if (typeof p.signal !== "string" || !FEEDBACK.has(p.signal)) return refuse("invalid_decision", ["SIGNAL"]);
      const cls = FEEDBACK.get(p.signal) ?? null;
      if (cls) {
        // An explicit statement by the user is the one thing allowed to set a relationship class with authority,
        // and only about someone who is actually part of this Situation.
        if (typeof p.partyId !== "string" || !sit.parties.some((x) => x.partyId === p.partyId) || sys.graph.classOf(p.partyId) === "self") return refuse("invalid_decision", ["PARTY"]);
        const from = sys.graph.classOf(p.partyId);
        // Raising someone to an internal class would let internal information reach them. That is never applied
        // on a single request: the server states the consequence and waits for an explicit, separate confirmation.
        if (isInternal(cls) && !isInternal(from)) {
          const partyId = p.partyId;
          const exposed = sys.store.all(session).filter((s) => s.parties.some((x) => x.partyId === partyId))
            .flatMap((s) => sys.correlator.eventsOf(s.id)).filter((e) => sys.graph.originClassOf(e) === "internal_only").length;
          const elevation = { id: sys.ids.next("elev"), tenantId: session.tenantId, userId: session.userId, partyId, from, to: cls, internalSourcesExposed: exposed, createdAt: sys.clock.now(), expiresAt: new Date(sys.clock.nowMs() + ELEVATION_TTL_MS).toISOString() };
          sys.elevations.push(elevation);
          recordUserEvent(sys, "user.feedback", sit.id, { kind: "trust_change_requested", to: cls });
          return { ok: true, status: "confirmation_required", detail: { elevationId: elevation.id, from, to: cls, internalSourcesExposed: exposed, consequence: "This person would be treated as internal: internal-only information could be included in replies to them.", acknowledge: TRUST_ACK } };
        }
        sys.graph.claim(p.partyId, cls, "user_confirmed");
        // Who someone is changes what may be shared: everything prepared involving them must be redone, everywhere.
        const changed = p.partyId;
        for (const s of sys.store.all(session).filter((s) => s.state !== "merged" && s.id !== sit.id && s.parties.some((x) => x.partyId === changed))) { sys.store.bumpContext(s.id); runTurn(sys, s.id, "decision:feedback:related"); }
        sys.store.bumpContext(sit.id);
      }
      recordUserEvent(sys, "user.feedback", sit.id, { kind: "feedback", signal: p.signal });
      runTurn(sys, sit.id, "decision:feedback");
      return { ok: true, status: "recorded" };
    }
  }
}

/** A user edit is a new proposal version with its own hash. Only content-free descriptors are kept as feedback. */
function edit(sys: Sys, sit: Situation, p: Record<string, unknown>): DecisionResult {
  const latest = sys.proposals.latest(sit.id);
  if (!latest || latest.status !== "presented" || latest.id !== p.proposalId || latest.version !== p.proposalVersion) return refuse("refused", ["STALE_PROPOSAL"], latest, sit);
  if (!Number.isInteger(p.contextVersion) || sit.contextVersion !== p.contextVersion) return refuse("refused", ["STALE_CONTEXT"], latest, sit);
  if (typeof p.body !== "string" || p.body.length === 0 || p.body.length > 20_000) return refuse("invalid_decision", ["BODY"]);
  latest.status = "withdrawn";
  const next: Proposal = sys.proposals.add({ ...structuredClone(latest), version: latest.version + 1, origin: "edited_by_user", status: "presented", contentHash: sha256(p.body), contentLength: p.body.length, createdAt: sys.clock.now() });
  sys.drafts.set(next, p.body);
  next.guardian = check(sys, next, "advisory", p.body);
  recordUserEvent(sys, "user.feedback", sit.id, { kind: "edit", lengthDelta: p.body.length - latest.contentLength, fromVersion: latest.version });
  decisionTurn(sys, sit, "decision:edit", sit.state, [`PROPOSAL_V${next.version}_EDITED`], { mode: "advisory", verdict: next.guardian.verdict, codes: next.guardian.reasons.map((r) => r.code), replans: 0 });
  return { ok: true, status: "edited", detail: { proposalVersion: next.version, contentHash: next.contentHash } };
}

function approve(sys: Sys, session: Session, sit: Situation, p: Record<string, unknown>): DecisionResult {
  const a = authorize(sys, session, sit, p);
  return a.ok && "decision" in a ? execute(sys, session, a.sit, a.proposal, a.decision) : a;
}

/** An approval that passed every check: the Situation is acting and the server holds the human decision record. */
export interface Authorized { ok: true; sit: Situation; proposal: Proposal; decision: DecisionRecord; resume: boolean }

/**
 * Every check an approval needs, without touching a provider: the payload names exactly what the user was shown
 * (proposal id, version, context version, content hash), nothing is pending or unresolved, and the authoritative
 * Guardian passes on fresh state. Only then is the human decision recorded, server-side. Used by the synchronous slice
 * path below and by the asynchronous action-engine path (src/api/sendPort.ts). `resume`: the send already reached the
 * provider, so nothing new is authorized and the caller only re-reads its outcome.
 */
export function authorizeApproval(sys: Sys, session: Session, payload: unknown): Authorized | DecisionResult {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return refuse("invalid_decision", ["NOT_AN_OBJECT"]);
  const p = payload as Record<string, unknown>;
  const extra = Object.keys(p).filter((k) => !FIELDS.get("approve")!.includes(k));
  if (extra.length) return refuse("invalid_decision", extra.map((k) => `UNKNOWN_FIELD:${k}`));
  const sit = owned(sys, session, p.situationId);
  if (!sit) return refuse("not_found", ["SITUATION"]);
  if (sit.state === "merged") return refuse("refused", ["SITUATION_MERGED"]);
  return authorize(sys, session, sit, p);
}

function authorize(sys: Sys, session: Session, sit: Situation, p: Record<string, unknown>): Authorized | DecisionResult {
  if (typeof p.proposalId !== "string" || !Number.isInteger(p.proposalVersion) || !Number.isInteger(p.contextVersion) || typeof p.contentHash !== "string") return refuse("invalid_decision", ["FIELD_TYPES"]);
  const proposal = sys.proposals.get(p.proposalId, p.proposalVersion as number);
  if (!proposal || proposal.situationId !== sit.id) return refuse("not_found", ["PROPOSAL"]);
  const latest = sys.proposals.latest(sit.id);
  let decision = sys.decisions.find((d) => d.proposalId === proposal.id && d.proposalVersion === proposal.version);

  // Replay: the send already reached the provider. Nothing new is authorized; the Executor answers from its
  // idempotency record. The payload must still be the very decision that was recorded.
  if (decision && (proposal.status === "executed" || proposal.status === "unknown")) {
    if (decision.userId !== session.userId || decision.contextVersion !== p.contextVersion || decision.contentHash !== p.contentHash) return refuse("refused", ["DECISION_MISMATCH"]);
    return { ok: true, sit, proposal, decision, resume: true };
  }

  // 0. Nothing is approved on an incomplete picture: unprocessed events, a message that could not be read,
  //    or an earlier send whose outcome is unresolved. Read fresh here, not from the last turn.
  if (sys.log.pendingFor(session) > 0) return refuse("refused", ["EVENTS_PENDING"], latest, sit);
  if (sit.understanding === "partial") return refuse("refused", ["NOT_FULLY_UNDERSTOOD"], latest, sit);
  if (holdOf(sys, sys.correlator.eventsOf(sit.id))) return refuse("refused", ["PRIOR_SEND_UNRESOLVED"], latest, sit);
  // 1. The decision must be about exactly what the user was shown. Checked on every attempt, first or retry.
  if (!latest || latest.version !== proposal.version || proposal.status !== "presented") return refuse("refused", ["STALE_PROPOSAL"], latest, sit);
  if (sit.contextVersion !== p.contextVersion) return refuse("refused", ["STALE_CONTEXT"], latest, sit);
  if (proposal.contentHash !== p.contentHash) return refuse("refused", ["CONTENT_MISMATCH"], latest, sit);

  // 2. Authoritative Guardian check on freshly read provider state. Also on every attempt.
  const g = check(sys, proposal, "authoritative", sys.drafts.get(proposal));
  const blocking = g.reasons.filter((r) => NOT_OVERRIDABLE.has(r.code)).map((r) => r.code);
  if (blocking.length) {
    decisionTurn(sys, sit, "decision:approve:refused", sit.state, blocking.map((c) => `REFUSED:${c}`), { mode: "authoritative", verdict: g.verdict, codes: g.reasons.map((r) => r.code), replans: 0 });
    // The conversation moved on: bring the new activity in so a fresh version can be offered.
    // The user is in the middle of deciding, so the fresh version is prepared now rather than on the next open.
    if (blocking.includes("CONTAINER_CHANGED")) { sync(sys); processPending(sys); openDecision(sys, sit.id); }
    return refuse("refused", blocking, sys.proposals.latest(sit.id), sys.store.get(sit.id));
  }

  // 3. Only now does a human decision exist. It is a server-side record bound to version, context and hash.
  if (!decision) {
    decision = { id: sys.ids.next("dec"), tenantId: session.tenantId, userId: session.userId, proposalId: proposal.id, proposalVersion: proposal.version, contextVersion: sit.contextVersion, contentHash: proposal.contentHash, at: sys.clock.now() };
    sys.decisions.push(decision);
  }
  setState(sys, sit.id, (s) => { s.state = "acting"; s.stateCause = `DECISION:${decision!.id}`; });
  proposal.status = "executing";
  return { ok: true, sit, proposal, decision, resume: false };
}

/**
 * A send that did not complete. Unknown (the provider may have it): the conversation is held until the user checks.
 * Refused or failed before the provider: the proposal is offered again. Shared by both execution paths.
 */
export function failSend(sys: Sys, sit: Situation, proposal: Proposal, ledger: SendRecord | undefined, reason: string, unknown: boolean): DecisionResult {
  if (ledger) ledger.status = unknown ? "unknown" : "failed";
  proposal.status = unknown ? "unknown" : "presented";
  setState(sys, sit.id, (s) => { s.state = "needs_user"; s.stateCause = unknown ? "EXECUTION_OUTCOME_UNKNOWN" : `EXECUTION_REFUSED:${reason}`; s.hold = unknown ? "EXECUTION_OUTCOME_UNKNOWN" : undefined; });
  decisionTurn(sys, sit, "decision:approve:not_completed", "acting", [unknown ? "EXECUTION_OUTCOME_UNKNOWN" : reason]);
  return refuse("refused", [unknown ? "EXECUTION_OUTCOME_UNKNOWN" : reason]);
}

/** The send's ledger entry, created before the provider is touched, so an unknown outcome is never lost. */
export function openLedger(sys: Sys, proposal: Proposal, decision: DecisionRecord): SendRecord {
  let ledger = sys.sends.find((s) => s.decisionId === decision.id);
  const { action } = proposal;
  if (!ledger) { ledger = { id: sys.ids.next("send"), decisionId: decision.id, accountId: action.accountId, containerId: action.containerId, anchorEventId: proposal.anchorEventId, targetIds: proposal.targetIds, acceptedTopics: proposal.acceptedTopics, status: "executing", verified: false }; sys.sends.push(ledger); }
  else if (ledger.status === "failed") ledger.status = "executing";
  return ledger;
}

/** Run the verified decision through the Executor. Re-entrant: a repeat reuses the same idempotency key. */
function execute(sys: Sys, session: Session, sit: Situation, proposal: Proposal, decision: DecisionRecord): DecisionResult {
  const { action } = proposal;
  const key = `decision:${decision.id}`;
  let ledger: SendRecord | undefined = sys.sends.find((s) => s.decisionId === decision.id);
  const fail = (reason: string, unknown = false): DecisionResult => failSend(sys, sit, proposal, ledger, reason, unknown);

  // The reviewed text becomes a provider draft. Preparation-level action: no human origin needed.
  if (!decision.draftProposalId) {
    const body = sys.drafts.get(proposal);
    if (body === null) return fail("CONTENT_UNAVAILABLE");
    const made = sys.executor.propose(session, { type: "CREATE_DRAFT", accountId: action.accountId, containerId: action.containerId, to: action.to, body }, "ai_recommendation");
    if (!made.ok) return fail(made.reason);
    decision.draftProposalId = made.proposalId;
  }
  const draft = sys.executor.execute(session, decision.draftProposalId, key);
  if (!draft.ok) return fail(draft.reason);

  // The send. Its "user" origin is derived here from the verified decision, never read from the client.
  if (!decision.sendProposalId) {
    const made = sys.executor.propose(session, { type: "SEND_EMAIL", accountId: action.accountId, containerId: action.containerId, draftId: draft.result.draftId!, revision: draft.result.revision! }, "user");
    if (!made.ok) return fail(made.reason);
    decision.sendProposalId = made.proposalId;
    sys.executor.confirm(session, made.proposalId);
  }
  // The ledger entry exists before the provider is touched, so an unknown outcome is never lost.
  ledger = openLedger(sys, proposal, decision);
  const sent = sys.executor.execute(session, decision.sendProposalId, key);
  if (!sent.ok) return fail(sent.reason, sent.status === "needs_reconcile");
  ledger.status = "executed"; ledger.messageId = sent.result.messageId;
  if (proposal.verified) return { ok: true, status: "already_executed", detail: { messageId: sent.result.messageId } };

  // Writeback verification: resolved only once the provider shows the effect.
  proposal.status = "executed";
  setState(sys, sit.id, (s) => { s.state = "verifying"; s.stateCause = "EXECUTED"; });
  let found = false;
  try { found = sys.provider.findMessage(action.accountId, action.containerId, sent.result.messageId!); }
  catch (err) { if (!(err instanceof ProviderUnavailable)) throw err; }
  if (!found) {
    setState(sys, sit.id, (s) => { s.state = "needs_user"; s.stateCause = "WRITEBACK_NOT_FOUND"; s.hold = "WRITEBACK_NOT_FOUND"; });
    decisionTurn(sys, sit, "decision:approve:unverified", "verifying", ["EXECUTED_ONCE", "WRITEBACK_NOT_FOUND"]);
    return { ok: true, status: "executed_unverified" };
  }
  proposal.verified = true; ledger.verified = true;
  const receipt = { id: sys.ids.next("rcpt"), situationId: sit.id, proposalId: proposal.id, proposalVersion: proposal.version, action: action.type, approvedBy: session.userId, approvedAt: decision.at, verified: true, summary: "Reply sent in the conversation. Approved by the user. Confirmed at the provider.", undo: "A sent message cannot be recalled." };
  sys.receipts.push(receipt);
  recordUserEvent(sys, "user.decision", sit.id, { kind: "approve", proposalVersion: proposal.version, edited: proposal.origin === "edited_by_user" });
  decisionTurn(sys, sit, "decision:approve:executed", "acting", ["HUMAN_ORIGIN_DERIVED_BY_SERVER", "EXECUTED_ONCE", "WRITEBACK_VERIFIED", `RECEIPT:${receipt.id}`], { mode: "authoritative", verdict: "REQUIRE_USER", codes: ["SATISFIED_BY_DECISION"], replans: 0 });
  // Our own send comes back from the connector as an event; it settles the ask through the normal path.
  sync(sys); processPending(sys);
  // If the echo has not arrived yet, a turn still moves the Situation out of "verifying" using the ledger.
  if (sys.store.get(sit.id).state === "verifying") runTurn(sys, sit.id, "decision:approve:settle");
  return { ok: true, status: "executed", detail: { receiptId: receipt.id, messageId: sent.result.messageId } };
}
