/**
 * Attention level of a Situation (Phase 3A attention boundary): the one place that says what, if anything, is put
 * in front of the user. Important is not the same as "needs you": Xaviour surfaces the SMALLEST useful obligation.
 *   needs_you            the user's judgment, approval, reply, confirmation or action is required
 *   must_know            consequential and worth knowing now, with no action the evidence proves is required
 *   not_fully_understood something may matter and could not be safely classified; never quiet
 *   watching             an unresolved state Xaviour follows, with nothing required yet
 *   quiet                safely absorbed
 * The invariant: header-only evidence may RAISE attention but never lower a consequential notice below must_know.
 * Only verified state lowers further: the user's own acknowledgement, their deferral, their own Sent mail, and (Phase
 * 3A-C) one body-evidence case: a declined payment that a CONFIRMED receipt for the SAME reference settled
 * (needs_you → must_know, never further). Any body claim may RAISE. Body evidence never makes anything "watching" or
 * quiet: with trust resting on a From header, "the other party owns the next move" cannot be proven (3A-C review,
 * round 1), so that lowering was taken out. Nothing in the evidence closes an ask, changes trust or marks CLEAR.
 * Always computed from current state, never stored: a deferral comes due by the clock alone, and a decision changes
 * the state without a turn. The Situation's stored state and cause are a trace of the last turn; this function
 * re-reads the evidence, and can only add to what the last turn put in front of the user.
 * Structured corrections (client projection v1, src/userContext.ts) are read here too. "This is mine", "Xaviour got
 * this wrong" and "I did not write this" only RAISE. "Someone else owns this" lowers to watching, on the user's own
 * word like a deferral, and only while the evidence is what the user saw. "I wrote this" makes that one message's
 * items count as the user's own; it never makes the message settle anything (src/derive.ts still requires proof).
 */
import { bookingSubjectKind, demandOf, machineKeyOf, strongerDemand, type Demand } from "./consequence.ts";
import { derive, type Derived } from "./derive.ts";
import { readerOf, readMarkerOf, subjectOf, type EvidenceFact } from "./evidence.ts";
import { confirmedDeadline } from "./liveNow.ts";
import { marksOf, type Sys } from "./system.ts";
import { confirmedOutboundFromSelf, isAutomatedEvent, verifiedFromSelf } from "./trust.ts";
import type { Attention, Situation, XEvent } from "./types.ts";

/* ── Phase 4 (2026-10-25) aging and false-positive guards for automated notices. Evidence from the first production
   mailbox: 33 of 43 "need you now" cards were machine notices 17–29 days old — booking confirmations, "you shared data"
   notices, expired one-time codes, deposits long paid. A notice is a snapshot of a moment; past a window it is something
   to know, not to do, unless a confirmed deadline still lies ahead. Nothing here lowers a human ask. ── */
const DAY_MS = 86_400_000;
/** A header-judged "act" notice (payment failed, past due, suspension…) stays in Now this long without a confirmed future deadline. */
export const NOTICE_ACT_DAYS = 14;
/** A body-raised "act" ("the message says you must act") stays in Now this long: it was the reader's inference, not the sender's family. */
export const EVIDENCE_ACT_DAYS = 7;
/** One-time codes and sign-in links are dead within hours and were asked for by the user: never a thing to do, quiet. */
const CODE_RE = /\b(one[- ]?time (code|passcode|password|pin)|verification (code|pin)|security code|sign[- ]?in (code|link)|log[- ]?in (code|link)|passcode|otp|2fa code|authentication code|confirmation code|your code (is|:)|code to (sign|log) ?in|magic link)\b/i;
/** Confirmations of a done thing: a reader's "you must act" on them is almost always the footer boilerplate. Data-sharing and
 *  export notices are deliberately NOT here: a grant the user did not make is a security matter, so a body raise stands for 7 days. */
const CONFIRMATION_RE = /\b(booking|reservation|order|registration|appointment|subscription|purchase|ticket|enrol?lment|application)s? (is |has been |was )?(confirmed|complete|completed|successful)\b|\bconfirmation (of|for) your\b|\bthanks?( you)?\b.{0,30}\bconfirmed\b|\bwelcome to\b|\byour (account|profile) is (ready|active)\b/i;
/** Obligations and security findings never age out of Now: only the user's word closes a failed payment, a past-due balance,
 *  a suspension threat, a security violation or a change of who controls the account. */
const NEVER_AGES = new Set(["payment_failure", "account_past_due", "suspension_risk", "security_violation", "account_control_change", "security_urgent"]);
/** Audit 2026-10-31: a suspension/deletion threat is a dated event, not a debt. Once its own stated window ("deleted in 1 day",
 *  "within 7 days") plus a grace week has passed, or 30 days when it states none, it has happened or not: worth knowing, still
 *  shown. Payment, past-due, security and account-control notices keep standing until the user's word. */
const THREAT_GRACE_DAYS = 7;
const THREAT_UNDATED_DAYS = 30;
function statedWindowDays(title: string): number | null {
  const m = title.match(/\b(?:in|within) (\d{1,3}) (day|week)s?\b/i);
  if (m) return Number(m[1]) * (m[2]!.toLowerCase() === "week" ? 7 : 1);
  if (/\btomorrow\b/i.test(title)) return 1;
  if (/\b(today|tonight)\b/i.test(title)) return 0;
  return null;
}
function threatLapsed(sys: Sys, sit: Situation): boolean {
  const windows = allTitles(sys, sit).map(statedWindowDays).filter((d): d is number => d !== null);
  const limit = windows.length ? Math.max(...windows) + THREAT_GRACE_DAYS : THREAT_UNDATED_DAYS;
  return newestAgeDays(sys, sit) > limit && confirmedDeadline(sys, sit) === null;
}
/** Rule 2 (7 Dec 2026, XAV-107): a "worth knowing" notice is a snapshot too. After this many days with nothing dated still ahead
 *  it is filed as quiet (kept, never deleted, one tap brings it back). Evidence: 126 of 231 worth-knowing cards in the pilot
 *  mailbox were 30-90 days old. Only notices that merely inform age (KNOW_AGES below). */
export const NOTICE_KNOW_DAYS = 30;
/** The only notice families that age: ones that merely inform. An allow-list on purpose, so a family nobody thought about
 *  (security, sign-in, a support case, a booking or flight change, money that may still be owed) keeps standing. */
const KNOW_AGES = new Set(["action_advised", "budget_threshold", "unclassified", "registration_pending", "deprecation", "payment_refund", "deposit_paid", "payment_notice"]);
/** True when a "know" notice may leave Today: all mail automated, old enough, every open notice of an ageing family and none
 *  conflicted, nothing dated ahead (whoever read the date, confirmed or not: a doubtful future date holds the card), and no
 *  security alert the owner did not expect. */
function noticeAgedOut(sys: Sys, sit: Situation, open: { families: string[]; status: string }[], facts: { predicate: string; value: string }[]): boolean {
  if (newestAgeDays(sys, sit) <= NOTICE_KNOW_DAYS || confirmedDeadline(sys, sit) !== null) return false;
  if (!sys.correlator.eventsOf(sit.id).every((e) => isAutomatedEvent(sys.graph, e))) return false; // never lowers mail a person wrote
  if (!open.every((n) => n.status !== "conflicted" && n.families.length > 0 && n.families.every((f) => KNOW_AGES.has(f)))) return false;
  if (facts.some((f) => f.predicate === "deadline" && /^\d{4}-\d{2}-\d{2}$/.test(f.value) && Date.parse(f.value) + DAY_MS > sys.clock.nowMs())) return false;
  return !unexpectedSecurity(sys, sit);
}
const hasStandingObligation = (notices: { families: string[] }[], lapsed = false): boolean =>
  notices.some((n) => n.families.some((f) => NEVER_AGES.has(f) && !(lapsed && f === "suspension_risk")));
export const isTimeBoundCode = (title: string): boolean => CODE_RE.test(title);
export const isConfirmationOnly = (title: string): boolean => CONFIRMATION_RE.test(title) && !/\b(declined|failed|unsuccessful|past[- ]due|overdue|cancel|refund|suspend)/i.test(title);
/** Age of the newest event of the Situation, in days, by the system clock. */
function newestAgeDays(sys: Sys, sit: Situation): number {
  const at = sys.correlator.eventsOf(sit.id).map((e) => Date.parse(e.occurredAt)).filter((t) => Number.isFinite(t));
  return at.length ? (sys.clock.nowMs() - Math.max(...at)) / DAY_MS : 0;
}
/** Older than the window, and nothing confirmed still ahead of the user. */
const agedOut = (sys: Sys, sit: Situation, days: number): boolean => newestAgeDays(sys, sit) > days && confirmedDeadline(sys, sit) === null;
const allTitles = (sys: Sys, sit: Situation): string[] => sys.correlator.eventsOf(sit.id).map((e) => e.meta.title ?? "");

/** Closed vocabulary: why the level is what it is. Content-free. */
export type AttentionReason =
  | "OPEN_ASK" | "CONFIRM_SUGGESTED" | "NOTICE_ACTION" | "CONFIRM_NOTICE_SETTLED" | "SEND_OUTCOME" | "DEFER_DUE" | "READ_AWAITING_DISMISS"
  | "EVIDENCE_ACTION" | "NOTICE_KNOW" | "NOTICE_SETTLEMENT_HINTED" | "PAYMENT_VERIFIED_RECEIVED"
  | "NOT_UNDERSTOOD" | "IN_FLIGHT" | "OWN_ADDRESS_UNPROVEN"
  | "NOTICE_ACKNOWLEDGED" | "WAITING_ON_OTHER" | "DEFERRED" | "PERSON_NOTHING_OWED"
  | "MACHINE_NO_CONSEQUENCE" | "OWN_MAIL" | "CLOSED"
  // Phase 3G: lifecycle and ownership read from the sender's own later word and from confirmed authorship.
  | "EVENT_UPCOMING" | "EVENT_PASSED" | "WAITING_ON_VENDOR" | "NOTICE_SUPERSEDED"
  // Rule 2 (XAV-107): a notice that only informed, older than NOTICE_KNOW_DAYS with nothing dated ahead.
  | "NOTICE_AGED"
  // From structured corrections (src/corrections.ts): the user's own word about this Situation.
  | "USER_CLAIMED" | "USER_FLAGGED" | "AUTHORSHIP_DENIED" | "OWNED_BY_OTHER"
  // Reconciliation (2026-11-12): the user's own message came back undelivered and they have not written again.
  | "DELIVERY_FAILED";

/**
 * Brief island (phase 4, pilot owner only): a sign-in code or login alert the owner did NOT ask for is a security matter.
 * The header rules call every code quiet; the Brief reading tells a requested code (tier timely_only) from an unexpected
 * one or a security alert. Only ever raises, from quiet to "worth knowing"; never lowers anything.
 */
function unexpectedSecurity(sys: Sys, sit: Situation): boolean {
  if (!sys.island || !sys.brief) return false;
  return sys.correlator.eventsOf(sit.id).some((e) => { const b = sys.brief!.get(e.id); return !!b && b.tier !== "timely_only" && (b.kindOfThing === "security_alert" || b.timelyKind === "sign_in_code"); });
}

export function attentionOf(sys: Sys, sit: Situation): Attention { return explainAttention(sys, sit).level; }

export function explainAttention(sys: Sys, sit: Situation): { level: Attention; reason: AttentionReason } {
  const is = (level: Attention, reason: AttentionReason) => ({ level, reason });
  if (sit.state === "merged") return is("quiet", "CLOSED");
  if (sit.hold) return is("needs_you", "SEND_OUTCOME");
  // The user's own word, before anything that could lower it. Each of these only raises (see src/userContext.ts). A
  // flag or a claim holds whatever a later turn makes of the state, until the user closes the card (which deletes it).
  const claim = sys.userContext.claims.get(sit.id);
  if (claim?.kind === "flagged") return is("needs_you", "USER_FLAGGED");
  if (sit.state !== "resolved" && sys.correlator.eventsOf(sit.id).some((e) => sys.userContext.notAuthored.has(e.id))) return is("needs_you", "AUTHORSHIP_DENIED");
  if (claim?.kind === "mine") return is("needs_you", "USER_CLAIMED");
  if (sit.understanding === "partial") {
    // Reconciliation (overnight audit 2026-11-12): a bounce waiting for its verdict is the only unread message here.
    // Its subject already says the user's message did not arrive; the rules below decide, and only that exact answer
    // is taken. Anything else (a stronger reason, another unread message, no own message before it) stays "not understood".
    const ahead = sys.reconcile && onlyBounceUnread(sys, sit) ? explainAttention(sys, { ...sit, understanding: "full" }) : null;
    return ahead?.reason === "DELIVERY_FAILED" ? ahead : is("not_fully_understood", "NOT_UNDERSTOOD");
  }
  // A deferral that has come due needs the user, in whatever state new mail left the Situation meanwhile (still
  // hidden, shown as must know, or needing the user for another reason): nothing below may lower it (review round 2).
  if (sit.state !== "resolved" && Boolean(sit.deferredUntil) && Date.parse(sit.deferredUntil!) <= sys.clock.nowMs()) return is("needs_you", "DEFER_DUE");
  // ... and once the timer turn has run: "show me this later" came due; nothing below may lower it (review round 1).
  if (sit.state === "needs_user" && sit.stateCause === "DEFER_ELAPSED") return is("needs_you", "DEFER_DUE");
  if (sit.state === "forming" || sit.state === "acting" || sit.state === "verifying") return is("not_fully_understood", "IN_FLIGHT"); // in flight: never quiet
  if (sit.state === "resolved") return is("quiet", "CLOSED");
  if (sit.state === "deferred") return is("watching", "DEFERRED"); // the user's own "later": verified, and it comes due
  // "Someone else owns this": the user's word, like a deferral, for exactly the evidence they saw. Anything new is judged afresh.
  if (claim?.kind === "someone_else" && sameEvents(claim.eventIds, sys.correlator.eventsOf(sit.id).map((e) => e.id))) return is("watching", "OWNED_BY_OTHER");

  const d = derive(sys.correlator, sys.items, sys.graph, sit.id, marksOf(sys));
  const facts = readerOf(sys).factsFor(sys, sit.id);
  // Phase 3G: a notice the sender's own later word superseded stands only while nothing read contradicts it; otherwise
  // it is conflicted, with its demand back, and the user confirms.
  const supersededStands = d.notices.some((n) => n.status === "superseded") && !contradicted(sys, sit, d, facts);
  const reopened = supersededStands ? [] : d.notices.filter((n) => n.status === "superseded").map((n) => ({ ...n, status: "conflicted" as const, demand: demandOf(n.families) }));
  // What the open notices ask for now: the strongest of them, or nothing.
  const open = [...d.openForUser.notices, ...reopened].filter((n) => n.demand !== "none");
  const demand = open.map((n) => n.demand as Demand).reduce<Demand | null>((a, b) => (a ? strongerDemand(a, b) : b), null);

  const owed = [...d.openForUser.asks, ...d.openForUser.commitments, ...d.openForUser.possibleAsks];
  if (owed.length) {
    // A message that carries one of the user's own addresses but that no connected mailbox vouches for: it may be
    // their own outreach or a forgery. Xaviour cannot say which, so it is neither a request the user must answer nor
    // quiet. Only when EVERY open item comes from such a message, and nothing else asks for the user.
    // The user's "I wrote this" makes that one message's open items theirs (a commitment in it is then owed).
    // Phase 3G: the user's own outreach from a confirmed address is theirs (trust.ts confirmedOutboundFromSelf).
    const unproven = (eventId: string) => { const e = sys.log.get(eventId); return sys.graph.isSelf(e.meta.author) && !confirmedOutboundFromSelf(sys.graph, e, sys.userContext.authored) && !isAutomatedEvent(sys.graph, e); };
    const confirm = d.suggested.asks.length + d.suggested.commitments.length > 0;
    if (owed.every((i) => unproven(i.eventId)) && demand !== "act" && !confirm) return is("not_fully_understood", "OWN_ADDRESS_UNPROVEN");
    return is("needs_you", "OPEN_ASK");
  }
  if (d.suggested.asks.length || d.suggested.commitments.length) return is("needs_you", "CONFIRM_SUGGESTED");
  // A required action stays required when later good news arrives: the user confirms the settlement, nothing infers
  // it from a header. Only a CONFIRMED receipt for the declined payment's own reference lowers it, to "must know"
  // (Phase 3A-C), and never while a body says the user must still act.
  if (demand === "act") {
    if (!demandsAction(facts) && verifiedPaymentReceived(sys, sit, d, facts)) return is("must_know", "PAYMENT_VERIFIED_RECEIVED");
    // Aged out: a generic "act" is weeks old, no confirmed deadline lies ahead, no body still says act, and nothing in it is a
    // standing obligation (payment, suspension, security, account control) → worth knowing, still shown, never deleted.
    // A lapsed threat whose own body said "act" (within the lapsed window) ages like any body raise (EVIDENCE_ACT_DAYS below).
    const lapsed = threatLapsed(sys, sit);
    const lapsedThreatOnly = lapsed && open.filter((n) => n.demand === "act").every((n) => n.families.includes("suspension_risk"));
    if ((!demandsAction(facts) || lapsedThreatOnly) && !hasStandingObligation(open, lapsed) && agedOut(sys, sit, NOTICE_ACT_DAYS)) return is("must_know", "NOTICE_KNOW");
    return is("needs_you", open.filter((n) => n.demand === "act").every((n) => n.status === "conflicted") ? "CONFIRM_NOTICE_SETTLED" : "NOTICE_ACTION");
  }
  // Reconciliation: raise only, and only when nothing stronger already speaks (an open ask, a suggested answer and an
  // "act" notice have returned above). The request never arrived, so "waiting on them" below would wait for ever.
  if (sys.reconcile && deliveryFailed(sys, sit, d)) return is("needs_you", "DELIVERY_FAILED");
  // Anything else the last turn put in front of the user (a message they read themselves and have not dismissed, a
  // deferral that ran out, a prepared draft) stays there: this function never lowers what the orchestrator decided.
  if (sit.state === "needs_user") return is("needs_you", sit.stateCause === "DEFER_ELAPSED" ? "DEFER_DUE" : sit.stateCause === "READ_BY_YOU" ? "READ_AWAITING_DISMISS" : "OPEN_ASK");
  if (sit.state === "prepared") return is("needs_you", "OPEN_ASK");
  if (demand === "know") {
    const titles = allTitles(sys, sit);
    // A one-time code or sign-in link the user asked for: quiet (the attention boundary's sec-11), never a thing to do.
    if (titles.length > 0 && titles.every(isTimeBoundCode)) return unexpectedSecurity(sys, sit) ? is("must_know", "NOTICE_KNOW") : is("quiet", "MACHINE_NO_CONSEQUENCE");
    // A body that says the user must act raises a "know" notice to "needs you", whoever said it (raising needs no proof) —
    // unless every message is a confirmation of a done thing, or the raise is older than its window.
    if (demandsAction(facts) && !titles.every(isConfirmationOnly) && !agedOut(sys, sit, EVIDENCE_ACT_DAYS)) return is("needs_you", "EVIDENCE_ACTION");
    // Phase 3G: a support case the vendor says it is working on (its own trusted mail, the deterministic reader) is
    // theirs to move; a reminder of an event the user registered for is worth knowing, dated.
    if (open.every((n) => n.families.includes("event_reminder"))) return confirmedDeadline(sys, sit) === null && confirmedDeadline(sys, sit, true) !== null ? is("quiet", "EVENT_PASSED") : is("must_know", "EVENT_UPCOMING");
    if (vendorOwnsCase(sys, d, facts)) return is("watching", "WAITING_ON_VENDOR");
    // Who owes the next action (V4 e2e, 26 Oct): the user's open question to them is newer than every open notice
    // ("could you give me an update on the case?"), so it is theirs to answer. A newer notice keeps it "worth knowing".
    const lastNotice = open.map((n) => sys.log.get(n.eventId).occurredAt).sort().at(-1) ?? "";
    if (d.waitingOnOthers.some((w) => sys.log.get(w.eventId).occurredAt > lastNotice)) return is("watching", "WAITING_ON_OTHER");
    if (noticeAgedOut(sys, sit, open, facts)) return is("quiet", "NOTICE_AGED");
    return is("must_know", open.every((n) => n.status === "conflicted") ? "NOTICE_SETTLEMENT_HINTED" : "NOTICE_KNOW");
  }
  if (d.waitingOnOthers.length) return is("watching", "WAITING_ON_OTHER");
  const events = sys.correlator.eventsOf(sit.id);
  // Phase 3G: every notice here was settled by its sender's own later word (and nothing contradicts it): handled.
  if (supersededStands && d.notices.every((n) => n.status === "superseded" || n.status === "info" || n.status === "acknowledged")) return is("quiet", "NOTICE_SUPERSEDED");
  if (d.notices.some((n) => n.status === "acknowledged")) return is("watching", "NOTICE_ACKNOWLEDGED"); // the user's own word
  // Phase 3G hardening (the authorship invariant): a human message carrying one of the user's addresses that nothing
  // PROVES theirs (no Sent copy, no word from the user), with nothing extracted from it to direct: a confirmed address
  // and the outbound shape may direct an ask, but may not make this quiet, handled or "waiting". The user says.
  if (events.some((e) => e.type.startsWith("message.") && sys.graph.isSelf(e.meta.author) && !isAutomatedEvent(sys.graph, e) && !verifiedFromSelf(sys.graph, e) && !sys.userContext.authored.has(e.id))) return is("not_fully_understood", "OWN_ADDRESS_UNPROVEN");
  if (events.length > 0 && events.every((e) => isAutomatedEvent(sys.graph, e))) {
    const titles = events.map((e) => e.meta.title ?? "");
    if (unexpectedSecurity(sys, sit)) return is("must_know", "NOTICE_KNOW");
    if (titles.every(isTimeBoundCode)) return is("quiet", "MACHINE_NO_CONSEQUENCE");
    // A header judged routine, but its body says the user must act: the body wins (raising needs no proof) — with the same guards.
    if (demandsAction(readerOf(sys).factsFor(sys, sit.id)) && !titles.every(isConfirmationOnly) && !agedOut(sys, sit, EVIDENCE_ACT_DAYS)) return is("needs_you", "EVIDENCE_ACTION");
    return is("quiet", "MACHINE_NO_CONSEQUENCE");
  }
  // The user's own proven mail with nothing asked of anyone: there is no state to follow.
  if (events.length > 0 && events.every((e) => verifiedFromSelf(sys.graph, e))) return is("quiet", "OWN_MAIL");
  return is("watching", "PERSON_NOTHING_OWED");
}

/**
 * Phase 3G: may the sender's own later word (derive's "superseded") stand? The header lifecycle is authoritative only
 * while nothing read says otherwise:
 *  - neither body read: the sender's two headers decide, unless a body is unreadable for good (security review 3G);
 *  - both read: the receipt must say "received" (the deterministic reader, not contradicted by the model), carry no
 *    part-payment wording, and be related to the decline by same_payment_reference (each names the one same reference
 *    with the same amounts); a receipt about another invoice, the same amount alone, or no reference at all is not
 *    this decline's receipt (3A-C reviews, rounds 1 and 2);
 *  - one side read and the other not: nothing can be checked, so it is not settled;
 *  - after the settlement: a machine message nobody read (when bodies are read in this Situation), a body that says
 *    "failed" or "still owed", or a claim of a failed payment or a demanded action, keeps it in front of the user.
 * Any of these makes the notice "conflicted" for attention purposes: the user confirms, Xaviour never guesses.
 */
function contradicted(sys: Sys, sit: Situation, d: Derived, facts: EvidenceFact[]): boolean {
  const events = sys.correlator.eventsOf(sit.id);
  const marker = (id: string) => readMarkerOf(sys, id);
  const read = (id: string) => marker(id)?.value === "body_read";
  const anyRead = events.some((e) => read(e.id));
  const atOf = (id: string) => sys.log.get(id).occurredAt;
  let settledAt = "";
  for (const n of d.notices.filter((x) => x.status === "superseded")) {
    // Security review 3G: the successor is the keyed one (same reference, product or template as derive used), never
    // another product's receipt that happens to share the Situation.
    const keyOf = (id: string) => { const e = sys.log.get(id); return machineKeyOf(e.meta.author, e.meta.title)?.key ?? null; };
    const nKey = keyOf(n.eventId);
    const successors = d.notices.filter((m) => m.status === "info" && atOf(m.eventId) > atOf(n.eventId) && m.resolves.some((f) => n.families.includes(f)) && (nKey === null || keyOf(m.eventId) === nKey));
    const m = successors.sort((a, b) => atOf(b.eventId).localeCompare(atOf(a.eventId)))[0];
    if (!m) return true;
    settledAt = settledAt && settledAt > atOf(m.eventId) ? settledAt : atOf(m.eventId);
    const dRead = read(n.eventId), rRead = read(m.eventId);
    const paymentFamily = n.families.some((f) => PAYMENT.has(f));
    if (paymentFamily && dRead !== rRead) return true; // money: a receipt checked against a decline, or neither read
    // Security review 3G: two headers settle money only while the bodies are still to be read; a body that could not be
    // fetched after its last attempt leaves the decline in front of the user instead of quiet for good.
    const unreadable = (id: string) => { const k = marker(id); return k?.value === "body_unreadable" && (k.attempt ?? 1) >= 3; };
    if (paymentFamily && !dRead && !rRead && (unreadable(n.eventId) || unreadable(m.eventId))) return true;
    if (dRead && rRead) {
      const pay = (sys.evidence.get(m.eventId) ?? []).find((c) => c.predicate === "payment_status");
      if (paymentFamily) {
        if (!pay || pay.readings.deterministic !== "received" || (pay.readings.model !== null && pay.readings.model !== "received")) return true;
        if ((marker(m.eventId)?.signals ?? []).includes("pay_partial")) return true;
        if (!(marker(m.eventId)?.relations ?? []).some((r) => r.kind === "same_payment_reference" && r.eventId === n.eventId)) return true;
      }
    }
  }
  if (!settledAt) return false;
  const money = d.notices.some((n) => n.status === "superseded" && n.families.some((f) => PAYMENT.has(f)));
  for (const e of events) {
    if (e.occurredAt < settledAt || e.source === "user") continue;
    if (sys.items.get(e.id)?.outcome === "cannot_decide") return true;
    // Money only: once bodies are read in this Situation, a later machine message nobody read could say "declined again".
    if (money && anyRead && isAutomatedEvent(sys.graph, e) && !read(e.id)) return true;
    if ((marker(e.id)?.signals ?? []).some((x) => x === "pay_failed" || x === "pay_partial")) return true;
  }
  // From the settling message on (its own body included): a failed payment or a demanded action keeps it in front of the user.
  return facts.some((f) => IN_FORCE.has(f.status) && f.observedAt >= settledAt && ((f.predicate === "payment_status" && f.value === "failed") || (f.predicate === "action_required" && f.value === "yes")));
}

/**
 * Phase 3G: a support case whose newest body, from the vendor's own trusted mail, says the vendor is working on it
 * (the deterministic reader's "next move: other"), with no later body saying "your move". Only support-case
 * families; a model-only reading is not enough to move ownership away from the user.
 */
function vendorOwnsCase(sys: Sys, d: Derived, facts: EvidenceFact[]): boolean {
  const open = d.openForUser.notices;
  if (!open.length || !open.every((n) => n.families.every((f) => f === "support_case_reply" || f === "support_case_opened"))) return false;
  const inForce = facts.filter((f) => f.predicate === "next_move" && IN_FORCE.has(f.status)).sort((a, b) => b.observedAt.localeCompare(a.observedAt));
  const moves = inForce.filter((f) => isAutomatedEvent(sys.graph, sys.log.get(f.eventId)));
  const newest = moves[0];
  // Security review 3G: a later human message (a rep writing "we need X from you") outranks the automated case mail.
  if (newest && inForce.some((f) => !isAutomatedEvent(sys.graph, sys.log.get(f.eventId)) && f.observedAt > newest.observedAt && f.readings.deterministic !== "other")) return false;
  // The model's silence is not disagreement; any other answer of its own ("user", "none", "unknown") is.
  return newest !== undefined && newest.readings.deterministic === "other" && (newest.readings.model === null || newest.readings.model === "other");
}

/**
 * Bookings (2026-11-12, behind `reconcile`): the day a plain booking or appointment confirmation or reminder names, while
 * that day is today or tomorrow; otherwise null. It only LABELS a card that is already shown as worth knowing
 * (clientProjection.ts adds the day to the card); it never changes a level, a reason, a section or what is offered.
 * Two reviews showed why it may do no more: the one date the body readers keep is the earliest "by / before / scheduled
 * for" date, which can be a cancel-by or reply-by day, and a subject cannot prove a notice is harmless. So nothing is
 * followed for later or filed as passed on this date.
 * Conditions: the card holds only automated mail; every open notice is a plain booking confirmation or reminder
 * (consequence.ts bookingSubjectKind) with no named consequence, carrying its own date that both body readers agree on,
 * or the deterministic reader alone uncontradicted, not before the mail and not more than a year after it. The window
 * runs from 36 hours before the UTC day until 14 hours after it ends (the day is then over everywhere).
 */
const BOOKING_SOON_MS = 36 * 3_600_000, DAY_OVER_MS = 14 * 3_600_000, BOOKING_HORIZON_MS = 366 * DAY_MS;
export function bookingSoon(sys: Sys, sit: Situation, open: { eventId: string; families: string[] }[]): string | null {
  if (!sys.reconcile || !open.length || !sys.correlator.eventsOf(sit.id).every((e) => e.source === "user" || isAutomatedEvent(sys.graph, e))) return null;
  const dates = readerOf(sys).factsFor(sys, sit.id).filter((f) => f.predicate === "deadline" && /^\d{4}-\d{2}-\d{2}$/.test(f.value)
    && (f.status === "CONFIRMED" || (f.status === "CANDIDATE" && f.readings.deterministic === f.value && (f.readings.model === null || f.readings.model === f.value))));
  const days: string[] = [];
  for (const n of open) {
    const mail = sys.log.get(n.eventId);
    if (!bookingSubjectKind(mail.meta.title ?? "") || n.families.length !== 1 || n.families[0] !== "unclassified") return null;
    const sent = Date.parse(mail.occurredAt.slice(0, 10)), day = dates.filter((f) => f.eventId === mail.id).map((f) => f.value).sort()[0];
    if (!day || Date.parse(day) < sent || Date.parse(day) > sent + BOOKING_HORIZON_MS) return null; // undated or implausible: no label
    days.push(day);
  }
  const now = sys.clock.nowMs();
  return days.sort().find((d) => Date.parse(`${d}T23:59:59.999Z`) + DAY_OVER_MS > now && Date.parse(`${d}T00:00:00.000Z`) - now <= BOOKING_SOON_MS) ?? null;
}

/**
 * Reconciliation (2026-11-12): a mail system's own "could not be delivered" notice for something the user sent. True
 * only while it is the last word: the bounce is automated, sits in a Situation with the user's own proven message
 * before it, and the user has neither written again nor acknowledged it. A bounce with no message of theirs before it
 * (backscatter from mail they never sent) proves nothing and is left to the ordinary notice rules.
 */
const BOUNCE_RE = /^\s*(undeliverable|undelivered mail|mail delivery (failed|failure|subsystem)|delivery status notification \(failure\)|delivery (has )?failed|returned mail|failure notice|message not delivered|delivery failure)(?![a-z])/i; // not \b: one wording ends in a bracket
export const isBounce = (sys: Sys, e: XEvent): boolean => isAutomatedEvent(sys.graph, e) && BOUNCE_RE.test(e.meta.title ?? "");
function deliveryFailed(sys: Sys, sit: Situation, d: Derived): boolean {
  const events = sys.correlator.eventsOf(sit.id);
  const bounce = events.filter((e) => isBounce(sys, e)).at(-1);
  // Overnight audit 2026-11-12: a bounce judged routine has no notice item, so the user's "I've dealt with it" is
  // recorded on the bounce itself (decisionApi.ts, dismiss); later routine mail does not bring it back.
  if (!bounce || sys.marks.confirmedResolved.has(bounce.id) || d.notices.some((n) => n.eventId === bounce.id && n.status === "acknowledged")) return false;
  const own = events.filter((e) => e.type.startsWith("message.") && verifiedFromSelf(sys.graph, e));
  return own.some((e) => e.occurredAt < bounce.occurredAt) && !own.some((e) => e.occurredAt > bounce.occurredAt);
}

/** Every message not understood in this Situation is one automated bounce (and there is exactly one). */
function onlyBounceUnread(sys: Sys, sit: Situation): boolean {
  const unread = sys.correlator.eventsOf(sit.id).filter((e) => sys.items.get(e.id)?.outcome !== "ok");
  return unread.length === 1 && isBounce(sys, unread[0]!);
}

/** The same set of event ids, in any order: the evidence has not changed since the user spoke. */
function sameEvents(seen: string[], now: string[]): boolean {
  return seen.length === now.length && now.every((id) => seen.includes(id));
}

// ── Phase 3A-C evidence rules. Xaviour's, not the reader's: the reader only supplies facts with a status. ─────────────
const IN_FORCE = new Set(["CONFIRMED", "CANDIDATE", "CONFLICTED"]);
const PAYMENT = new Set(["payment_failure", "account_past_due"]);

/**
 * A body says the user must act: an unconditional "action required", or "your move". Raising needs no proof, so one
 * reader is enough, with two discounts learned from the first real reading (Phase 3A-C):
 *  - a reader that contradicts itself is not saying "act": "your move" next to its own "only if this wasn't you" or
 *    "no action needed" is awareness (the model said "your move" on most notices, conditional ones included);
 *  - a reader the other one explicitly contradicts does not raise: that disagreement is "not shown either way", and
 *    the Situation keeps the level its header gave it, which is still shown.
 * Judged per event (one body, both readers), over the claims in force.
 */
function demandsAction(facts: EvidenceFact[]): boolean {
  const byEvent = new Map<string, EvidenceFact[]>();
  for (const f of facts) if (IN_FORCE.has(f.status)) byEvent.set(f.eventId, [...(byEvent.get(f.eventId) ?? []), f]);
  for (const own of byEvent.values()) {
    const act = own.find((f) => f.predicate === "action_required")?.readings;
    const move = own.find((f) => f.predicate === "next_move")?.readings;
    for (const [me, them] of [["deterministic", "model"], ["model", "deterministic"]] as const) {
      const a = act?.[me] ?? null, aOther = act?.[them] ?? null, m = move?.[me] ?? null, mOther = move?.[them] ?? null;
      if (a === "yes" && (aOther === null || aOther === "yes" || aOther === "unknown")) return true;
      const quietAct = (x: string | null) => x === "conditional" || x === "no";
      if (m === "user" && !quietAct(a) && !quietAct(aOther) && (mOther === null || mOther === "user" || mOther === "unknown")) return true;
    }
  }
  return false;
}

/**
 * Declined payment, needs_you → must_know (and never further). Every open "act" notice is a payment failure or a
 * past-due notice. For EACH of them there must be a CONFIRMED "received" claim in force that is:
 *  - about the same subject (the same billing entity of the same sender),
 *  - later than the decline,
 *  - from a body related to the decline's body by same_payment_reference (each names one reference, the same one,
 *    with the same amounts; a shared mention or an amount alone is never proof),
 *  - not a part payment or a body that says money is still owed,
 * and, after the earliest decline, no other body in the Situation says "failed" (by either reader, or by its pattern
 * codes) and no message in it is unread: an unread message could say anything.
 */
function verifiedPaymentReceived(sys: Sys, sit: Situation, d: Derived, facts: EvidenceFact[]): boolean {
  const acts = d.openForUser.notices.filter((n) => n.demand === "act");
  if (!acts.length || !acts.every((n) => n.families.every((f) => PAYMENT.has(f)))) return false;
  const declineIds = new Set(acts.map((n) => n.eventId));
  const earliest = acts.map((n) => sys.log.get(n.eventId).occurredAt).sort()[0]!;
  for (const e of sys.correlator.eventsOf(sit.id)) {
    if (declineIds.has(e.id) || e.occurredAt <= earliest) continue;
    const marker = readMarkerOf(sys, e.id);
    if (!marker || marker.value !== "body_read") return false; // unread or unreadable after the decline
    const said = (sys.evidence.get(e.id) ?? []).some((c) => c.predicate === "payment_status" && (c.readings.deterministic === "failed" || c.readings.model === "failed"));
    if (said || (marker.signals ?? []).includes("pay_failed")) return false;
  }
  return acts.every((n) => {
    const decline = sys.log.get(n.eventId);
    const subject = subjectOf(sys, decline);
    return facts.some((r) => r.predicate === "payment_status" && r.value === "received" && r.status === "CONFIRMED"
      && r.subject === subject && r.observedAt > decline.occurredAt
      && (readMarkerOf(sys, r.eventId)?.relations ?? []).some((x) => x.kind === "same_payment_reference" && x.eventId === n.eventId)
      && !(readMarkerOf(sys, r.eventId)?.signals ?? []).includes("pay_partial"));
  });
}
