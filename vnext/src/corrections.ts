/**
 * Structured user corrections (client projection v1): a closed list, never free text and never model authority.
 *   this_is_mine           "This is mine". On a message that carries the user's address unproven: "I wrote this".
 *   not_mine               "Not mine". On a message that carries the user's address unproven: "I did not write this".
 *   someone_else_owns      "Someone else owns this"
 *   already_handled        "Already handled"
 *   not_important          "Not important to me"
 *   xaviour_got_this_wrong "Xaviour got this wrong" (optional closed `aspect`)
 *   xaviour_got_this_right "Xaviour got this right" (learning increment, behind `reconcile`): positive feedback, kept
 *                          for evaluation. It changes no card and grants nothing; asked once per card and its evidence.
 * Each one either records confirmed user context (src/userContext.ts) or goes through the Decision API's existing path
 * (src/decisionApi.ts), so every guard there still applies: a message Xaviour could not read, or a send whose outcome is
 * unknown, cannot be closed by a correction either. Corrections may make Xaviour MORE cautious or record what the user
 * confirmed. None changes a relationship class, a trust rule, a sender's standing or what may be sent, and none speaks
 * for anything but this Situation (no "always" rule is learned from "not important").
 * The request carries the card's `version`: a correction on a card that changed since it was shown is refused. The
 * server accepts only the corrections the card offered (`correctionsFor`), so the list a client shows is authoritative.
 */
import { explainAttention } from "./attention.ts";
import { decide, recordUserEvent } from "./decisionApi.ts";
import { derive } from "./derive.ts";
import { marksOf, type Sys } from "./system.ts";
import { isAutomatedEvent, verifiedFromSelf } from "./trust.ts";
import type { Session, Situation } from "./types.ts";
import { WRONG_ASPECTS, type WrongAspect } from "./userContext.ts";

export const CORRECTIONS = ["this_is_mine", "not_mine", "someone_else_owns", "already_handled", "not_important", "xaviour_got_this_wrong", "xaviour_got_this_right"] as const;
export type Correction = (typeof CORRECTIONS)[number];
export type CorrectionResult =
  | { ok: true; status: string }
  | { ok: false; error: "unauthenticated" | "invalid_correction" | "not_found" | "refused"; reasons: string[]; currentVersion?: number };

const FIELDS = new Set(["correction", "version", "aspect"]);
/** Corrections that close the Situation: they go through the Decision API's dismiss, with its guards. */
const CLOSING = new Set<Correction>(["not_mine", "already_handled", "not_important"]);

/** Messages in this Situation that carry the user's address with no connected mailbox vouching for them. */
function unprovenOwn(sys: Sys, sit: Situation) {
  return sys.correlator.eventsOf(sit.id).filter((e) => sys.graph.isSelf(e.meta.author) && !verifiedFromSelf(sys.graph, e) && !isAutomatedEvent(sys.graph, e));
}

/**
 * Labels depend on the card: on an unproven own-address message the question is "did you write this?"; on a handled
 * card "This is mine" reads "Bring back"; on a waiting card "Already handled" reads "They already replied". The code
 * the server accepts is the same structured correction either way (no new vocabulary, same journal, same replay).
 */
export function correctionLabel(c: Correction, authorship: boolean, section?: "NOW" | "DECIDE" | "WAITING" | "HANDLED" | "WORTH_KNOWING"): string {
  if (authorship && c === "this_is_mine") return "I wrote this";
  if (authorship && c === "not_mine") return "I did not write this";
  if (section === "HANDLED" && c === "this_is_mine") return "Bring back";
  if (section === "WAITING" && c === "already_handled") return "They already replied";
  if (section === "WAITING" && c === "this_is_mine") return "This is mine";
  return { this_is_mine: "This is mine", not_mine: "Not mine", someone_else_owns: "Someone else owns this", already_handled: "Already handled", not_important: "Not important to me", xaviour_got_this_wrong: "Xaviour got this wrong", xaviour_got_this_right: "Xaviour got this right" }[c];
}

/** What the user may say about this card, now. Nothing is offered that the server would refuse for the card's state. */
export function correctionsFor(sys: Sys, sit: Situation): Correction[] {
  if (sit.state === "merged" || sit.hold) return []; // a send outcome must be resolved first; nothing else is decided over it
  const all = offered(sys, sit);
  // A message Xaviour could not read is read by the user ("I've read it") before anything may close or lower it.
  const left = sit.understanding === "partial" ? all.filter((c) => !CLOSING.has(c) && c !== "someone_else_owns") : all;
  // "Got this right" sits beside "got this wrong", until the user has said it about exactly this evidence.
  const events = sys.correlator.eventsOf(sit.id), said = sys.userContext.endorsed.get(sit.id);
  const asked = said !== undefined && events.every((e) => e.source === "user" || said.includes(e.id));
  return sys.reconcile && left.includes("xaviour_got_this_wrong") && !asked ? [...left, "xaviour_got_this_right"] : left;
}

function offered(sys: Sys, sit: Situation): Correction[] {
  const { level, reason } = explainAttention(sys, sit);
  switch (reason) {
    case "IN_FLIGHT": return [];
    case "OWN_ADDRESS_UNPROVEN": return ["this_is_mine", "not_mine", "xaviour_got_this_wrong"];
    case "AUTHORSHIP_DENIED": return ["already_handled"];
    case "NOT_UNDERSTOOD": return ["this_is_mine", "xaviour_got_this_wrong"]; // closing it needs "I've read it" first
    case "USER_CLAIMED": return ["not_mine", "someone_else_owns", "already_handled", "not_important"];
    case "USER_FLAGGED": return ["this_is_mine", "not_mine", "someone_else_owns", "already_handled", "not_important"];
    case "OWNED_BY_OTHER": return ["this_is_mine", "already_handled", "not_important"];
    case "WAITING_ON_OTHER": case "WAITING_ON_VENDOR": return ["this_is_mine", "already_handled", "someone_else_owns", "xaviour_got_this_wrong"];
    case "NOTICE_SUPERSEDED": case "EVENT_PASSED": case "NOTICE_AGED": return ["this_is_mine", "xaviour_got_this_wrong"];
    case "CLOSED": return ["this_is_mine", "xaviour_got_this_wrong"]; // "Bring back" on a handled card (Phase 3G)
    default: break;
  }
  if (level === "quiet") return ["this_is_mine", "xaviour_got_this_wrong"];
  if (level === "must_know") return ["this_is_mine", "not_important", "xaviour_got_this_wrong"];
  if (level === "watching") return ["this_is_mine", "already_handled", "xaviour_got_this_wrong"];
  return ["not_mine", "someone_else_owns", "already_handled", "not_important", "xaviour_got_this_wrong"];
}

const refuse = (error: Exclude<CorrectionResult, { ok: true }>["error"], reasons: string[], currentVersion?: number): CorrectionResult => ({ ok: false, error, reasons, currentVersion });

/** Save without changing anything but the version: a correction is a change the next card must reflect. */
function touch(sys: Sys, id: string): void {
  const s = sys.store.get(id);
  sys.store.save(s, s.version);
}

export function correct(sys: Sys, session: Session | null, situationId: unknown, payload: unknown): CorrectionResult {
  if (!session) return refuse("unauthenticated", ["NO_SESSION"]);
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return refuse("invalid_correction", ["NOT_AN_OBJECT"]);
  const p = payload as Record<string, unknown>;
  const extra = Object.keys(p).filter((k) => !FIELDS.has(k));
  if (extra.length) return refuse("invalid_correction", extra.map((k) => `UNKNOWN_FIELD:${k}`));
  const c = p.correction;
  if (typeof c !== "string" || !(CORRECTIONS as readonly string[]).includes(c)) return refuse("invalid_correction", ["UNKNOWN_CORRECTION"]);
  const correction = c as Correction;
  if (correction === "xaviour_got_this_right" && !sys.reconcile) return refuse("invalid_correction", ["UNKNOWN_CORRECTION"]); // switch off: the name does not exist
  if (!Number.isInteger(p.version)) return refuse("invalid_correction", ["VERSION"]);
  if (p.aspect !== undefined && (correction !== "xaviour_got_this_wrong" || !(WRONG_ASPECTS as readonly unknown[]).includes(p.aspect))) return refuse("invalid_correction", ["ASPECT"]);
  // Ownership: someone else's Situation looks exactly like one that does not exist.
  if (typeof situationId !== "string" || !sys.store.has(situationId)) return refuse("not_found", ["SITUATION"]);
  const sit = sys.store.get(situationId);
  if (sit.tenantId !== session.tenantId || sit.userId !== session.userId) return refuse("not_found", ["SITUATION"]);
  if (sit.state === "merged") return refuse("refused", ["SITUATION_MERGED"]);
  if (p.version !== sit.version) return refuse("refused", ["STALE_VERSION"], sit.version);
  if (!correctionsFor(sys, sit).includes(correction)) {
    const why = sit.hold ? "SEND_OUTCOME_UNRESOLVED" : sit.understanding === "partial" && (CLOSING.has(correction) || correction === "someone_else_owns") ? "READ_FIRST" : "NOT_OFFERED";
    return refuse("refused", [why], sit.version);
  }

  const { reason } = explainAttention(sys, sit);
  const authorship = reason === "OWN_ADDRESS_UNPROVEN";
  const events = sys.correlator.eventsOf(sit.id).map((e) => e.id);
  // Any applied word that brings the card back or says it is wrong withdraws a remembered "It was me" (src/incident.ts).
  const record = () => { if (correction !== "xaviour_got_this_right") sys.userContext.incidents.delete(sit.id); return recordUserEvent(sys, "user.feedback", sit.id, { kind: "correction", correction, ...(p.aspect ? { aspect: String(p.aspect) } : {}) }); };
  const dismiss = (): CorrectionResult => {
    const r = decide(sys, session, { kind: "dismiss", situationId: sit.id });
    if (!r.ok) return refuse("refused", r.reasons, sys.store.get(sit.id).version);
    sys.userContext.claims.delete(sit.id);
    record();
    return { ok: true, status: "closed" };
  };

  switch (correction) {
    case "xaviour_got_this_right": {
      sys.userContext.endorsed.set(sit.id, events);
      touch(sys, sit.id);
      record();
      return { ok: true, status: "endorsed" };
    }
    case "this_is_mine": {
      if (authorship) {
        // "I wrote this": those messages' items are the user's own. A "from you, to you" ask in them is closed by this
        // word through the Decision API (the one thing src/derive.ts accepts for it); a commitment in them is now owed.
        const own = unprovenOwn(sys, sit).map((e) => e.id);
        own.forEach((id) => sys.userContext.authored.add(id));
        const self = sys.graph.selfId();
        const d = derive(sys.correlator, sys.items, sys.graph, sit.id, marksOf(sys));
        // Only what the user "asked themselves": never a commitment, which their word makes owed, not settled.
        const closable = [...d.openForUser.asks, ...d.openForUser.possibleAsks]
          .filter((x) => own.includes(x.eventId) && x.from === self && x.to === self);
        for (const x of closable) decide(sys, session, { kind: "confirm_resolved", situationId: sit.id, itemId: x.id });
        touch(sys, sit.id);
        record();
        return { ok: true, status: "authorship_confirmed" };
      }
      sys.userContext.claims.set(sit.id, { kind: "mine", at: sys.clock.now(), eventIds: events });
      touch(sys, sit.id);
      record();
      return { ok: true, status: "claimed" };
    }
    case "not_mine": {
      if (authorship) {
        // "I did not write this": something used the user's address. More caution, never less: it needs the user.
        unprovenOwn(sys, sit).forEach((e) => sys.userContext.notAuthored.add(e.id));
        touch(sys, sit.id);
        record();
        return { ok: true, status: "authorship_denied" };
      }
      return dismiss();
    }
    case "someone_else_owns": {
      // Not the user's to answer: a reply prepared for them is withdrawn, so it can no longer be approved.
      const latest = sys.proposals.latest(sit.id);
      if (latest?.status === "presented") latest.status = "withdrawn";
      sys.userContext.claims.set(sit.id, { kind: "someone_else", at: sys.clock.now(), eventIds: events });
      touch(sys, sit.id);
      record();
      return { ok: true, status: "owned_by_other" };
    }
    case "already_handled": return dismiss();
    case "not_important": {
      // Recorded as feedback about THIS Situation only. Nothing is learned that would hide a future notice.
      const f = decide(sys, session, { kind: "feedback", situationId: sit.id, signal: "not_important" });
      if (!f.ok) return refuse("refused", f.reasons, sys.store.get(sit.id).version);
      return dismiss();
    }
    case "xaviour_got_this_wrong": {
      sys.userContext.claims.set(sit.id, { kind: "flagged", at: sys.clock.now(), eventIds: events, ...(p.aspect ? { aspect: p.aspect as WrongAspect } : {}) });
      touch(sys, sit.id);
      record();
      return { ok: true, status: "flagged" };
    }
  }
}
