/**
 * Canonical client projection, version 1 (docs/CANONICAL-CLIENT-PROJECTION.md): the one read model the web canvas and
 * iOS render identically. Computed on read from Xaviour's state and never stored as truth. Every field is a closed
 * code, a date, a masked subject line or a phrase templated from codes: no model-written summary, no message body,
 * excerpt, reference, amount or provider id. Evidence and Situations are named by opaque handles only.
 * Section, owner and level are decided HERE and nowhere else; a client renders them and never recomputes them.
 *   Today    the user owns the next move now (NEEDS_YOU work), and consequential things to know (MUST_KNOW, owner NONE)
 *   Decide   the user's judgment: confirm a suggested settlement, check a send outcome, a not-understood message
 *            (NOT_FULLY_UNDERSTOOD), a message carrying the user's address unproven, and anything the user flagged
 *   Waiting  Xaviour follows it: someone else (OTHER) or Xaviour (XAVIOUR: a deferral to bring back, a send in flight)
 *            owns the next move, or nothing is owed now (NONE) but the state is still open
 *   Tidy     QUIET: routine machine mail, the user's own mail, and closed Situations. Only QUIET lands here
 * Live Now is an overlay on a card (src/liveNow.ts), never a section, and never part of the canvas status.
 */
import { bookingSoon, explainAttention, type AttentionReason } from "./attention.ts";
import { isPaymentPending, senderOrg } from "./consequence.ts";
import { correctionLabel, correctionsFor, type Correction } from "./corrections.ts";
import { WRONG_ASPECTS, WRONG_ASPECT_LABEL, type WrongAspect } from "./userContext.ts";
import { replyBasis } from "./capabilities.ts";
import { derive, type Derived } from "./derive.ts";
import { readerOf } from "./evidence.ts";
import { engagementOf, obligationOf, relationshipOf, securityTierOfCard, type Engagement, type RelationshipBasis } from "./engagement.ts";
import { confirmedDeadline, liveNowOf, refreshLive, type LiveNowView } from "./liveNow.ts";
import { draftTargets } from "./orchestrator.ts";
import { canvas, SOURCE_LABEL as SOURCE } from "./projection.ts";
import { marksOf, type Sys } from "./system.ts";
import { isVip } from "./brief/memoryRules.ts";
import type { SecurityTier } from "./consequence.ts";
import { isAutomatedEvent } from "./trust.ts";
import { partyRef } from "./api/compose.ts";
import { briefCardOf, type BriefCardView } from "./brief/briefCard.ts";
import { likelySettledBy } from "./brief/likelySettled.ts";
import type { Attention, CanvasStatus, Presence, RelationshipClass, Session, Situation, XEvent } from "./types.ts";

export const PROJECTION_VERSION = 1 as const;
export type Section = "Today" | "Decide" | "Waiting" | "Tidy";
export const SECTIONS: readonly Section[] = ["Today", "Decide", "Waiting", "Tidy"];
export type AttentionLevel = "NEEDS_YOU" | "MUST_KNOW" | "NOT_FULLY_UNDERSTOOD" | "WATCHING" | "QUIET";
/** USER / OTHER / XAVIOUR own the next move. NONE: no actor needs to do anything now. UNKNOWN: Xaviour cannot say safely. */
export type NextMoveOwner = "USER" | "OTHER" | "XAVIOUR" | "NONE" | "UNKNOWN";
/** Closed list. `via: "detail"` opens the Situation; `via: "decision"` posts `{action, version}` to the decision endpoint. */
export type ActionId = "review" | "see_context" | "acknowledge" | "confirm_settled" | "still_open" | "mark_read" | "defer" | "resolve_live" | "checked_sent" | "checked_not_sent";
export interface ActionRef { action: ActionId; label: string; via: "decision" | "detail" }
/** `aspects`: the optional short reasons a client may send with "Xaviour got this wrong" (only with the learning switch). */
export interface CorrectionRef { correction: Correction; label: string; aspects?: { aspect: WrongAspect; label: string }[] }
export interface SourceFreshness { sourceState: "current" | "not_current" | "reconnect"; asOf: string }

export interface SituationProjection {
  projectionVersion: typeof PROJECTION_VERSION;
  situationId: string;
  /** The Situation's version. Decisions and corrections send it back; a stale one is refused. */
  version: number;
  section: Section;
  attentionLevel: AttentionLevel;
  reasonCode: AttentionReason;
  title: string; reason: string; currentState: string;
  /** `ref`: an opaque, per-tenant reference to a known person (compose resolves it to the real recipient server-side). Persons only. */
  party: { display: string; kind: "person" | "organisation" | "you"; initials: string; ref?: string };
  relationshipLabel: string;
  nextMoveOwner: NextMoveOwner;
  /** ISO day of a CONFIRMED deadline (both evidence readers agreed): the next one, else the last that passed. Never one reader's date. */
  dueAt: string | null;
  /** Only while Live Now: the stated expiry. */
  expiresAt: string | null;
  freshness: SourceFreshness;
  /** The earliest live source lease behind this card, or null when a source is not current. */
  verifiedUntil: string | null;
  preparedAction: { proposalId: string; proposalVersion: number; contextVersion: number; contentHash: string; intent: string; guardian: { verdict: string; codes: string[] }; executableNow: boolean } | null;
  primaryAction: ActionRef | null;
  secondaryActions: ActionRef[];
  correctionOptions: CorrectionRef[];
  /** Only with the learning switch: the user's "It was me" on this card is remembered for its incident (src/incident.ts). "Bring back" withdraws it. */
  remembered?: "incident";
  detailAvailable: boolean;
  liveNow: LiveNowView | null;
  /** Phase 6: the Brief reading of this card (closed codes, memory rules applied). Present only for the pilot owner. */
  brief?: BriefCardView | null;
  /** Provenance, never navigation: which connected sources the evidence came from. */
  sources: string[];
  activity: { messages: number; latestAt: string | null };
  /** Release 110: the newest email in this card is one the owner SENT (Gmail's own Sent label, so an alias counts) after
   *  someone else wrote: the ball is with them. The Brief page files such a card under Waiting, never "Needs you". */
  ownerRepliedLast?: boolean;
  /** Release 114: the newest message from someone else is from a person the owner said should never wait. */
  vip?: boolean;
  /** Phase 3G: while someone else owns the next move: who, since when, what they owe, and when a follow-up is due by policy (null: none). */
  waiting: { on: string; since: string; owed: string; followUpAt: string | null; ref?: string } | null;
  /** The candidate information architecture (Phase 3I), computed beside `section` and not yet navigation. */
  candidateSection: CandidateSection;
  /**
   * Phase 3L: Xaviour's next move, templated from this card's own structured facts (reason code, prepared action and its
   * Guardian verdict, confirmed deadline, next-move owner, source freshness, the offered actions). `approve` states exactly
   * what the primary decision does, so a client can show "if you approve" before the user chooses. Never a model's words.
   */
  recommendation: Recommendation;
  /** Recovery 2026-11-05: how the user stands with whoever is behind this card (src/engagement.ts). Closed code. */
  engagement: Engagement;
  /**
   * Whether a reply draft exists ("ready": `preparedAction`), would be made on opening ("possible": the prepare path's
   * own checks pass: an open ask, an established party, supporting facts in a topic), or not ("none", with why).
   */
  draft: DraftView;
  /**
   * Recovery 2026-11-05: how the user knows the person this card is about (src/engagement.ts relationshipOf), so a
   * client can say it truthfully. Null when the card is not about a person (an organisation's notices, the user's own mail).
   *   same_org  their organisation is the user's      recent   the user wrote to them in the synced mail
   *   contact   a relationship Xaviour holds           history  Gmail's Sent holds mail to them: "written before, not recently"
   *   none      "never, as far as Xaviour can see"     unknown  "Xaviour couldn't check" (never shown as "never")
   * Evidence of a relationship only: it never makes a reply owed; the ask and draft rules decide that.
   */
  relationship: { basis: RelationshipBasis } | null;
  /**
   * Release 100: an open promise the OWNER made on this card (derive's openForUser.commitments, owner = self). `what` is
   * the commitment's own short label (the reader's validated label, never message text); `due` is the card's confirmed
   * deadline day when there is one (the engine keeps no separate date per commitment). Absent when there is none.
   */
  promise?: { what: string; due: string | null } | null;
}
export interface Recommendation { move: string; approve: string | null; note: string | null }
export type { Engagement };
export type DraftWhy = "NO_VERIFIED_ANSWER" | "UNCERTAIN" | "FIRST_CONTACT" | "RELATIONSHIP_UNKNOWN" | "OWN_PROMISE" | "NOT_A_CONVERSATION" | "GUARDIAN" | "SOURCE_NOT_CURRENT";
export interface DraftView { state: "ready" | "possible" | "none"; why: DraftWhy | null }

export interface ProjectionHeader {
  projectionVersion: typeof PROJECTION_VERSION; now: string;
  status: CanvasStatus; message: string;
  counts: Record<Section, number>; attention: Record<AttentionLevel, number>;
  sources: { source: string; state: SourceFreshness["sourceState"]; asOf: string }[];
  presences: Record<Presence, "dim" | "soft" | "bright" | "cannot_check">;
  liveNow: (LiveNowView & { situationId: string; title: string; party: string })[];
}

export const LEVEL: Record<Attention, AttentionLevel> = { needs_you: "NEEDS_YOU", must_know: "MUST_KNOW", not_fully_understood: "NOT_FULLY_UNDERSTOOD", watching: "WATCHING", quiet: "QUIET" };

/** Who owns the next move, from Xaviour's state alone (never a model). Exhaustive by type: a new reason must be placed. */
const OWNER: Record<AttentionReason, NextMoveOwner> = {
  OPEN_ASK: "USER", NOTICE_ACTION: "USER", EVIDENCE_ACTION: "USER", DEFER_DUE: "USER", USER_CLAIMED: "USER", DELIVERY_FAILED: "USER",
  CONFIRM_SUGGESTED: "USER", CONFIRM_NOTICE_SETTLED: "USER", SEND_OUTCOME: "USER", READ_AWAITING_DISMISS: "USER", USER_FLAGGED: "USER", AUTHORSHIP_DENIED: "USER",
  NOT_UNDERSTOOD: "UNKNOWN", OWN_ADDRESS_UNPROVEN: "UNKNOWN",
  NOTICE_KNOW: "NONE", NOTICE_SETTLEMENT_HINTED: "NONE", PAYMENT_VERIFIED_RECEIVED: "NONE",
  WAITING_ON_OTHER: "OTHER", OWNED_BY_OTHER: "OTHER", DEFERRED: "XAVIOUR", IN_FLIGHT: "XAVIOUR", NOTICE_ACKNOWLEDGED: "NONE", PERSON_NOTHING_OWED: "NONE",
  MACHINE_NO_CONSEQUENCE: "NONE", OWN_MAIL: "NONE", CLOSED: "NONE",
  EVENT_UPCOMING: "NONE", EVENT_PASSED: "NONE", WAITING_ON_VENDOR: "OTHER", NOTICE_SUPERSEDED: "NONE", NOTICE_AGED: "NONE",
};
/** Where a card lives. Exhaustive by type. QUIET reasons, and only they, map to Tidy. */
const SECTION: Record<AttentionReason, Section> = {
  OPEN_ASK: "Today", NOTICE_ACTION: "Today", EVIDENCE_ACTION: "Today", DEFER_DUE: "Today", USER_CLAIMED: "Today", DELIVERY_FAILED: "Today",
  NOTICE_KNOW: "Today", NOTICE_SETTLEMENT_HINTED: "Today", PAYMENT_VERIFIED_RECEIVED: "Today",
  CONFIRM_SUGGESTED: "Decide", CONFIRM_NOTICE_SETTLED: "Decide", SEND_OUTCOME: "Decide", READ_AWAITING_DISMISS: "Decide", USER_FLAGGED: "Decide", AUTHORSHIP_DENIED: "Decide",
  NOT_UNDERSTOOD: "Decide", OWN_ADDRESS_UNPROVEN: "Decide",
  // In flight is "not fully understood" only so it can never be quiet; it is Xaviour's move, not a question for the user.
  IN_FLIGHT: "Waiting", WAITING_ON_OTHER: "Waiting", OWNED_BY_OTHER: "Waiting", DEFERRED: "Waiting", NOTICE_ACKNOWLEDGED: "Waiting", PERSON_NOTHING_OWED: "Waiting",
  MACHINE_NO_CONSEQUENCE: "Tidy", OWN_MAIL: "Tidy", CLOSED: "Tidy",
  EVENT_UPCOMING: "Today", EVENT_PASSED: "Tidy", WAITING_ON_VENDOR: "Waiting", NOTICE_SUPERSEDED: "Tidy", NOTICE_AGED: "Tidy",
};
/**
 * Phase 3G/3I candidate information architecture, computed beside the current sections and NOT yet shown: NOW (the
 * user acts), DECIDE (their judgment), WAITING (someone else's move), HANDLED (understood, nothing required) and
 * WORTH_KNOWING (meaningful, no action: a digest, not a queue). Exhaustive by reason.
 */
export type CandidateSection = "NOW" | "DECIDE" | "WAITING" | "HANDLED" | "WORTH_KNOWING";
const CANDIDATE: Record<AttentionReason, CandidateSection> = {
  OPEN_ASK: "NOW", NOTICE_ACTION: "NOW", EVIDENCE_ACTION: "NOW", DEFER_DUE: "NOW", USER_CLAIMED: "NOW", DELIVERY_FAILED: "NOW",
  CONFIRM_SUGGESTED: "DECIDE", CONFIRM_NOTICE_SETTLED: "DECIDE", SEND_OUTCOME: "DECIDE", READ_AWAITING_DISMISS: "DECIDE", USER_FLAGGED: "DECIDE", AUTHORSHIP_DENIED: "DECIDE",
  NOT_UNDERSTOOD: "DECIDE", OWN_ADDRESS_UNPROVEN: "DECIDE",
  NOTICE_KNOW: "WORTH_KNOWING", NOTICE_SETTLEMENT_HINTED: "WORTH_KNOWING", PAYMENT_VERIFIED_RECEIVED: "WORTH_KNOWING", EVENT_UPCOMING: "WORTH_KNOWING",
  IN_FLIGHT: "WAITING", WAITING_ON_OTHER: "WAITING", WAITING_ON_VENDOR: "WAITING", OWNED_BY_OTHER: "WAITING", DEFERRED: "WAITING", NOTICE_ACKNOWLEDGED: "WAITING", PERSON_NOTHING_OWED: "HANDLED",
  MACHINE_NO_CONSEQUENCE: "HANDLED", OWN_MAIL: "HANDLED", CLOSED: "HANDLED", NOTICE_SUPERSEDED: "HANDLED", NOTICE_AGED: "HANDLED", EVENT_PASSED: "HANDLED",
};
export const candidateSectionOf = (reason: AttentionReason): CandidateSection => CANDIDATE[reason];
/** "3 need you now · 2 to decide · 4 more to know": each number is a space the canvas shows, never a sum across them. */
export function needsYouSentence(n: Record<CandidateSection, number>): string {
  const parts: string[] = [];
  if (n.NOW) parts.push(`${n.NOW} need${n.NOW === 1 ? "s" : ""} you now`);
  if (n.DECIDE) parts.push(`${n.DECIDE} to decide`);
  if (!parts.length) parts.push("Nothing needs you now");
  if (n.WORTH_KNOWING) parts.push(`${n.WORTH_KNOWING} more to know`);
  return parts.join(" · ") + ".";
}
/** Order inside Decide: what is most at risk first. */
const DECIDE_ORDER: AttentionReason[] = ["SEND_OUTCOME", "AUTHORSHIP_DENIED", "USER_FLAGGED", "CONFIRM_NOTICE_SETTLED", "CONFIRM_SUGGESTED", "OPEN_ASK", "READ_AWAITING_DISMISS", "NOT_UNDERSTOOD", "OWN_ADDRESS_UNPROVEN"];

const FAMILY: Record<string, string> = {
  payment_failure: "A payment failed", account_past_due: "An account is past due", suspension_risk: "An account may be suspended",
  action_required: "The sender says action is required", action_advised: "The sender advises an action", deprecation: "Something you use is being retired",
  security_violation: "A security problem was reported", security_alert: "A security alert", account_control_change: "Control of an account changed",
  budget_threshold: "A budget threshold was reached", support_case_reply: "A support case has a reply", support_case_opened: "A support case was opened",
  booking_change: "A booking changed", auth_security: "A sign-in or password change", registration_pending: "A registration awaits approval", event_reminder: "An event you registered for is coming up",
  // Audit 2026-11-05: these fell back to "A consequential notice".
  payment_partial: "A part payment; a balance may remain", payment_refund: "A refund or reversal", unclassified: "Xaviour judged this worth knowing from its subject",
  payment_due: "A bill is due soon", deposit_paid: "A deposit was paid", security_urgent: "Your account's security needs you now",
  // Payment evidence 2026-11-13: say only what is known. No time without timing evidence; no "paid" without a word for it.
  payment_requested: "A deposit payment is requested", payment_notice: "A deposit payment notice, not confirmed as paid",
};
const RELATIONSHIP: Record<RelationshipClass, string> = {
  self: "You", my_team: "Your team", my_company: "Your company", customer: "Customer", partner: "Partner", vendor: "Vendor",
  personal: "Personal", automated: "Automated sender", unknown_external: "Not known to Xaviour",
};

/** The Brief view plus a cross-card "likely settled" when one is found (title masked like every title). */
function withLikely(sys: Sys, id: string, view: BriefCardView | null): BriefCardView | null {
  if (!view) return view;
  const l = likelySettledBy(sys, id);
  return l ? { ...view, likely: { at: l.at, title: maskTitle(l.title), eventId: l.eventId } } : view;
}

/** HTML entities some senders put in a subject (&nbsp;, &amp;, &#8217;), decoded so a card never shows them raw. */
const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", ndash: "–", mdash: "—", hellip: "…", euro: "€", pound: "£" };
export function decodeEntities(t: string): string {
  return t.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
    const code = e[0] === "#" ? (e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : NaN;
    if (Number.isFinite(code)) return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : m;
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Subject line for display: entities decoded; addresses, amounts and long digit runs masked; never more than 80 characters. */
export function maskTitle(t: string): string {
  const out = decodeEntities(t).replace(/[^\s<>()"',;:]+@[^\s<>()"',;:]+\.[a-z]{2,}/gi, "[address]")
    .replace(/(?:[$€£¥]\s?\d[\d.,]*|\d[\d.,]*\s?(?:EUR|USD|GBP|€|\$|£))/gi, "[amount]")
    .replace(/\d{5,}/g, "•••••").replace(/\s+/g, " ").trim();
  return (out.length > 80 ? `${out.slice(0, 79)}…` : out) || "(no subject)";
}
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const initialsOf = (s: string) => (s.includes("@") ? s.split("@")[0]!.replace(/[^a-z]/gi, "").slice(0, 2) : s.split(/[\s.-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("")).toUpperCase() || "·";
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const familiesOf = (d: Derived) => [...new Set((d.openForUser.notices.length ? d.openForUser.notices : d.notices).flatMap((n) => n.families))];
/**
 * The card's family in words. A payment notice says "paid" only when the body of EVERY such notice on the card was read
 * and both readers confirmed payment received on that same mail; another mail's receipt never speaks for it.
 */
function familyText(sys: Sys, sit: Situation, d: Derived): string {
  const family = familiesOf(d)[0] ?? "";
  if (family !== "payment_notice") return FAMILY[family] ?? "A consequential notice";
  const facts = readerOf(sys).factsFor(sys, sit.id).filter((f) => f.predicate === "payment_status" && f.value === "received" && f.status === "CONFIRMED");
  const notices = (d.openForUser.notices.length ? d.openForUser.notices : d.notices).filter((n) => n.families.includes("payment_notice"));
  return FAMILY[notices.length > 0 && notices.every((n) => facts.some((f) => f.eventId === n.eventId)) ? "deposit_paid" : family]!;
}
/** A payment notice whose status nothing confirms (familyText still says so): the next step is to look, not "nothing to do". */
const paymentUnknown = (sys: Sys, sit: Situation, d: Derived) => familiesOf(d)[0] === "payment_notice" && familyText(sys, sit, d) === FAMILY.payment_notice;

/** The person or organisation this card is about: the latest author who is not the user, else whom the user is waiting on. */
function partyOf(sys: Sys, events: XEvent[], d: Derived): Pick<SituationProjection, "party" | "relationshipLabel"> & { address?: string } {
  // Messages first: a shared file or a calendar entry is context, not the person this is about.
  const candidates = [...events].reverse().filter((e) => e.source !== "user" && !sys.graph.isSelf(e.meta.author));
  const other = candidates.find((e) => e.type.startsWith("message.")) ?? candidates[0];
  const awaited = d.waitingOnOthers[0] && sys.graph.parties.get(d.waitingOnOthers[0].to);
  if (!other && awaited && sys.graph.classOf(awaited.id) !== "self") return { party: { display: awaited.display, kind: "person", initials: initialsOf(awaited.display), ref: partyRef(sys.session.tenantId, awaited.id) }, relationshipLabel: RELATIONSHIP[sys.graph.classOf(awaited.id)], address: sys.graph.identityOf(awaited.id) };
  if (!other) {
    const own = events.some((e) => e.type === "message.sent");
    return { party: { display: "You", kind: "you", initials: "You" }, relationshipLabel: own ? "Your own mail" : "Your address, not proven to be you" };
  }
  if (isAutomatedEvent(sys.graph, other)) { const org = senderOrg(other.meta.author) || "Automated sender"; return { party: { display: org, kind: "organisation", initials: initialsOf(org) }, relationshipLabel: "Automated sender" }; }
  const p = sys.graph.resolve(other.meta.author);
  return { party: { display: p.display, kind: "person", initials: initialsOf(p.display), ref: partyRef(sys.session.tenantId, p.id) }, relationshipLabel: RELATIONSHIP[sys.graph.classOf(p.id)], address: other.meta.author };
}

/**
 * The card's title: a subject line, masked. For a notice card, the subject of the open notice that sets the level (the
 * strongest demand, then the earliest), so the title and the reason speak about the same message.
 */
function titleOf(sys: Sys, sit: Situation, d: Derived): string {
  const open = d.openForUser.notices.filter((n) => n.demand !== "none").sort((a, b) => (a.demand === b.demand ? sys.log.get(a.eventId).occurredAt.localeCompare(sys.log.get(b.eventId).occurredAt) : a.demand === "act" ? -1 : 1));
  return maskTitle(open[0] ? sys.log.get(open[0].eventId).meta.title : sit.title);
}

/** One templated sentence from the reason code and derived counts. Never a model's words. */
function reasonText(sys: Sys, sit: Situation, reason: AttentionReason, d: Derived, who: string, prepared: boolean, tier: SecurityTier | null = null): string {
  // Security tiers (ii) and (iii): a sign-in to check is a question for the user; a confirmation is routine.
  if (reason === "NOTICE_KNOW" && tier === "review") return `${familyText(sys, sit, d)}. Check that it was you.`;
  if (reason === "NOTICE_KNOW" && tier === "info") return `${familyText(sys, sit, d)}. A routine security notification; nothing to do.`;
  switch (reason) {
    case "OPEN_ASK": {
      if (prepared) return `${who} is waiting on you. A reply is prepared for you to check.`;
      const asks = d.openForUser.asks.length, mine = d.openForUser.commitments.length, maybe = d.openForUser.possibleAsks.length;
      return asks ? `${who} asked you something that is still open.` : mine ? "You said you would do something that is still open." : maybe ? `${who} may be asking something of you.` : "Something here is still open for you.";
    }
    case "NOTICE_ACTION": return `${familyText(sys, sit, d)}. It needs you to act.`;
    case "EVIDENCE_ACTION": return "The message itself says you need to act.";
    case "DELIVERY_FAILED": return "Your message was not delivered. Check the address and send it again.";
    case "DEFER_DUE": return "You asked to see this again. It is back.";
    case "USER_CLAIMED": return "You said this is yours.";
    case "NOTICE_KNOW": return `${familyText(sys, sit, d)}. Worth knowing; nothing to decide.`;
    case "NOTICE_SETTLEMENT_HINTED": return `${familyText(sys, sit, d)}. Later mail suggests it is settled.`;
    case "PAYMENT_VERIFIED_RECEIVED": return "A payment failed, then a receipt for that same payment was confirmed.";
    case "CONFIRM_SUGGESTED": return "Someone may have settled this already. Is it settled?";
    case "CONFIRM_NOTICE_SETTLED": return `${familyText(sys, sit, d)}. Later mail suggests it is settled. Is it?`;
    case "SEND_OUTCOME": return "A send could not be confirmed. Check what happened before anything else.";
    case "READ_AWAITING_DISMISS": return "You read it yourself. Is anything needed?";
    case "USER_FLAGGED": return "You said Xaviour got this wrong. Tell Xaviour what is right.";
    case "AUTHORSHIP_DENIED": return "A message used your address and you say you did not write it.";
    case "NOT_UNDERSTOOD": return "Xaviour could not read this safely, so it cannot say who it is for.";
    case "OWN_ADDRESS_UNPROVEN": return "It carries your address, but no connected mailbox shows you sent it. Did you write it?";
    case "IN_FLIGHT": return sit.state === "forming" ? "Xaviour is still reading this." : "Xaviour is finishing something you approved.";
    case "WAITING_ON_OTHER": return `You asked ${who === "You" ? "someone" : who} something. Waiting for their answer.`;
    case "WAITING_ON_VENDOR": return `${who} says they are working on it. Waiting for their update.`;
    case "EVENT_UPCOMING": return "An event you registered for is coming up. Worth knowing; nothing to decide.";
    case "NOTICE_SUPERSEDED": return `${familyText(sys, sit, d)}, then the sender said it was settled. Handled.`;
    case "EVENT_PASSED": return "An event you registered for has taken place. Handled.";
    case "NOTICE_AGED": return `${familyText(sys, sit, d)}, more than 30 days ago with nothing dated ahead. Filed as quiet; kept, not deleted.`;
    case "OWNED_BY_OTHER": return "You said someone else owns this. Xaviour keeps an eye on it.";
    case "DEFERRED": return `You set this aside until ${day(sit.deferredUntil!)}. Xaviour will bring it back.`;
    case "NOTICE_ACKNOWLEDGED": return "You acknowledged this. Xaviour keeps an eye on it.";
    case "PERSON_NOTHING_OWED": return "Nothing is owed either way right now.";
    case "MACHINE_NO_CONSEQUENCE": return "Routine mail. Nothing here changes your day.";
    case "OWN_MAIL": return "Your own mail. Nothing was asked.";
    case "CLOSED": return sys.correlator.eventsOf(sit.id).some((e) => sys.userContext.authored.has(e.id)) ? "You confirmed you wrote this. Nothing is open."
      : sys.userContext.incidents.has(sit.id) ? "You said this was you. Later mail about the same incident stays closed. Bring it back to undo that."
      : sit.resolution === "dismissed" ? "You closed this." : "Handled. Nothing is open.";
  }
}

/** The primary and secondary actions this card offers. Each is accepted by the decision endpoint for this card's state. */
function actionsFor(sit: Situation, reason: AttentionReason, prepared: boolean, live: boolean, unread: boolean, tier: SecurityTier | null = null): { primary: ActionRef | null; secondary: ActionRef[] } {
  const see: ActionRef = { action: "see_context", label: "See context", via: "detail" };
  const later: ActionRef = { action: "defer", label: "Later", via: "decision" };
  const ack = (label: string): ActionRef => ({ action: "acknowledge", label, via: "decision" });
  const out = ((): { primary: ActionRef | null; secondary: ActionRef[] } => {
    switch (reason) {
      case "OPEN_ASK": return prepared ? { primary: { action: "review", label: "Check & approve", via: "detail" }, secondary: [later, see] } : { primary: see, secondary: [later] };
      case "NOTICE_ACTION": case "EVIDENCE_ACTION": case "USER_CLAIMED": case "DELIVERY_FAILED": return { primary: ack("I've dealt with it"), secondary: [later, see] };
      case "DEFER_DUE": return { primary: see, secondary: [ack("Done"), later] };
      // Security tier (ii): review it first; "It was me" is the user's word that closes it.
      case "NOTICE_KNOW": case "NOTICE_SETTLEMENT_HINTED": case "PAYMENT_VERIFIED_RECEIVED":
        return reason === "NOTICE_KNOW" && tier === "review" ? { primary: { ...see, label: "Check it was you" }, secondary: [ack("It was me")] } : { primary: ack("Got it"), secondary: [see] };
      case "CONFIRM_SUGGESTED": return { primary: { action: "confirm_settled", label: "Yes, it's settled", via: "decision" }, secondary: [{ action: "still_open", label: "Still open", via: "decision" }, see] };
      case "CONFIRM_NOTICE_SETTLED": return { primary: { action: "confirm_settled", label: "Yes, it's settled", via: "decision" }, secondary: [see] };
      case "SEND_OUTCOME": return { primary: { ...see, label: "Check what happened" }, secondary: [] };
      case "READ_AWAITING_DISMISS": return { primary: ack("Nothing needed"), secondary: [see] };
      case "NOT_UNDERSTOOD": return { primary: { action: "mark_read", label: "I've read it", via: "decision" }, secondary: [see] };
      case "AUTHORSHIP_DENIED": return { primary: { ...see, label: "See the message" }, secondary: [] };
      case "OWN_ADDRESS_UNPROVEN": case "USER_FLAGGED": return { primary: null, secondary: [see] }; // the corrections are the answers
      case "WAITING_ON_OTHER": case "OWNED_BY_OTHER": case "NOTICE_ACKNOWLEDGED": case "PERSON_NOTHING_OWED": return { primary: see, secondary: [ack("Stop following")] };
      case "WAITING_ON_VENDOR": return { primary: see, secondary: [ack("Stop following")] };
      case "EVENT_UPCOMING": return { primary: ack("Got it"), secondary: [see] };
      case "NOTICE_SUPERSEDED": case "EVENT_PASSED": case "NOTICE_AGED": return { primary: null, secondary: [see] };
      case "DEFERRED": return { primary: see, secondary: [ack("Done")] };
      case "IN_FLIGHT": return { primary: null, secondary: [] };
      case "MACHINE_NO_CONSEQUENCE": case "OWN_MAIL": case "CLOSED": return { primary: null, secondary: [see] };
    }
  })();
  // Nothing that closes or defers a card is offered while a send is unresolved or a message could not be read.
  const blocked = Boolean(sit.hold) || sit.understanding === "partial";
  const ok = (a: ActionRef) => !(blocked && (a.action === "acknowledge" || a.action === "defer"));
  const secondary = out.secondary.filter(ok);
  // On hold for a send whose outcome is unknown: only the user can tell, by checking their Sent folder.
  if (sit.hold === "EXECUTION_OUTCOME_UNKNOWN") secondary.unshift({ action: "checked_sent", label: "I checked Sent: it was sent", via: "decision" }, { action: "checked_not_sent", label: "I checked Sent: it was not sent", via: "decision" });
  if (live) secondary.unshift({ action: "resolve_live", label: "Understood", via: "decision" });
  // A message Xaviour could not read: the user's "I've read it" is the way forward, whatever else the card says.
  const read: ActionRef = { action: "mark_read", label: "I've read it", via: "decision" };
  const primary = out.primary && ok(out.primary) ? out.primary : null;
  if (unread && !sit.hold && primary?.action !== "mark_read") return { primary: read, secondary: primary ? [primary, ...secondary] : secondary };
  return { primary, secondary };
}

/** Freshness of every source behind this card: the worst state, the oldest check, the earliest lease. */
function freshnessOf(sys: Sys, events: XEvent[]): { freshness: SourceFreshness; verifiedUntil: string | null } {
  const accounts = [...new Set(events.filter((e) => e.source !== "user").map((e) => e.providerRef.accountId))];
  const leases = accounts.map((a) => sys.leases.get(a));
  const state = leases.some((l) => l?.reauthRequired) ? "reconnect" as const : accounts.every((a) => sys.leases.isLive(a)) ? "current" as const : "not_current" as const;
  const asOf = leases.map((l) => l?.verifiedAt ?? "never").sort()[0] ?? sys.clock.now();
  return { freshness: { sourceState: accounts.length ? state : "current", asOf }, verifiedUntil: state === "current" && leases.length ? leases.map((l) => l!.verifiedUntil).sort()[0]! : null };
}

/** One Situation as every client sees it. Null for a merged Situation or one this session does not own. */
export function projectSituation(sys: Sys, session: Session, id: string): SituationProjection | null {
  const projected = projectBase(sys, session, id);
  if (!projected) return null;
  const [base, ctx] = projected;
  return { ...base, recommendation: recommendationOf(base, sys.clock.now().slice(0, 10), ctx.ownPromise, ctx) };
}
const EMPTY_RECOMMENDATION: Recommendation = { move: "", approve: null, note: null };
/** What the recommendation templates read beyond the card's own fields: closed codes, a date, the ask's short label. */
export interface RecommendationContext { ownPromise: boolean; askWhat: string | null; obligation: { family: string; org: string; dueSoon: string | null } | null;
  /** What the mail proves about a payment it reports: "unknown" (a notice with no status) or "pending" (still processing). */
  payment: "unknown" | "pending" | null }

/** The day a "due in 5 days" subject names, counted from the message's own date. Header wording only; never `dueAt`. */
function statedDueDay(title: string, occurredAt: string): string | null {
  const m = title.match(/\bdue (?:in|within) (\d{1,3}) (day|week)s?\b/i);
  const days = m ? Number(m[1]) * (m[2]!.toLowerCase() === "week" ? 7 : 1) : /\bdue tomorrow\b/i.test(title) ? 1 : /\bdue today\b/i.test(title) ? 0 : null;
  return days === null ? null : new Date(Date.parse(occurredAt) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Recovery 2026-11-05: the draft a card can honestly promise. "possible" only when the prepare path's own checks pass
 * (orchestrator draftTargets, then capabilities replyBasis: an open ask, an established party, a reply destination,
 * a fact the recipients may see in one of the ask's topics). Never claims a draft that preparation would refuse.
 */
function draftOf(sys: Sys, sit: Situation, d: Derived, reason: AttentionReason, engagement: Engagement, prepared: boolean, onlyPossible: boolean, fresh: SourceFreshness, known: RelationshipBasis | null): DraftView {
  const none = (why: DraftWhy | null): DraftView => ({ state: "none", why });
  if (prepared) return { state: "ready", why: null };
  const notConversation = engagement === "notice" || engagement === "obligation" || engagement === "unsolicited";
  if (reason !== "OPEN_ASK") return none(notConversation ? "NOT_A_CONVERSATION" : null);
  if (sit.stateCause === "MY_COMMITMENT_OPEN") return none("OWN_PROMISE");
  if (onlyPossible) return none("UNCERTAIN");
  if (notConversation) return none("NOT_A_CONVERSATION");
  const plan = draftTargets(sys, sit.id, d);
  if (!plan.targets.length) return none(plan.fresh.length ? (known === "unknown" ? "RELATIONSHIP_UNKNOWN" : "FIRST_CONTACT") : plan.own.length ? "OWN_PROMISE" : "NO_VERIFIED_ANSWER");
  if (sit.stateCause.startsWith("GUARDIAN_")) return none("GUARDIAN");
  const basis = replyBasis(sys, d, plan.targets);
  if ("stop" in basis) return none(basis.stop === "cannot_decide:source_unavailable" ? "SOURCE_NOT_CURRENT" : "NO_VERIFIED_ANSWER");
  return fresh.sourceState === "current" ? { state: "possible", why: null } : none("SOURCE_NOT_CURRENT");
}

function projectBase(sys: Sys, session: Session, id: string): [SituationProjection, RecommendationContext] | null {
  if (!sys.store.has(id)) return null;
  const sit = sys.store.get(id);
  if (sit.tenantId !== session.tenantId || sit.userId !== session.userId || sit.state === "merged") return null;
  const { level, reason } = explainAttention(sys, sit);
  const d = derive(sys.correlator, sys.items, sys.graph, sit.id, marksOf(sys));
  const events = [...sys.correlator.eventsOf(sit.id)].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const { party, relationshipLabel, address } = partyOf(sys, events, d);
  // "May be asking something" (possible asks only) is a question for the user's judgment, not work they owe.
  const p = sys.proposals.latest(sit.id);
  const presented = p && p.status === "presented" ? p : null;
  const onlyPossible = reason === "OPEN_ASK" && presented === null && d.openForUser.asks.length + d.openForUser.commitments.length === 0 && d.openForUser.possibleAsks.length > 0;
  const live = liveNowOf(sys, sit.id);
  const unread = events.some((e) => sys.items.get(e.id)?.outcome === "cannot_decide" && !sys.marks.readByUser.has(e.id));
  const tier = securityTierOfCard(sys, d);
  const { primary, secondary } = actionsFor(sit, reason, presented !== null, live !== null, unread, tier);
  const engagement = engagementOf(sys, d, events, reason, onlyPossible);
  const relationship = party.kind === "person" && address ? { basis: relationshipOf(sys, address) } : null;
  // Recovery 2026-11-05: an uncertain ask, a first contact's ask and an ask from someone Xaviour could not check are the
  // user's judgment, in BOTH section codes.
  const judgment = onlyPossible || (reason === "OPEN_ASK" && presented === null && (engagement === "first_contact" || engagement === "uncertain"));
  // Security tiers (consequence.ts securityTierOf), in the candidate space only (the level and the v1 section follow the
  // attention level, unchanged): only tier (i) is in Now; tier (ii) "was this you?" is Decide, also when a body raised
  // it; tier (iii), a confirmation, is handled unless a body raised it (then Decide).
  const securityDecide = (tier === "review" && (reason === "NOTICE_KNOW" || reason === "EVIDENCE_ACTION")) || (tier === "info" && reason === "EVIDENCE_ACTION");
  const candidate = judgment || securityDecide ? "DECIDE" : tier === "info" && reason === "NOTICE_KNOW" ? "HANDLED" : CANDIDATE[reason];
  const latest = events.at(-1)?.occurredAt ?? null;
  const fresh = freshnessOf(sys, events);
  const obligation = obligationOf(sys, d, reason);
  const ob = obligation && sys.log.get(obligation.eventId);
  const ctx: RecommendationContext = {
    ownPromise: sit.stateCause === "MY_COMMITMENT_OPEN",
    askWhat: d.openForUser.asks[0]?.what.replace(/[\s.!?]+$/, "") || null,
    obligation: obligation && ob ? { family: obligation.family, org: senderOrg(ob.meta.author) || party.display, dueSoon: statedDueDay(ob.meta.title, ob.occurredAt) } : null,
    payment: reason === "NOTICE_KNOW" && paymentUnknown(sys, sit, d) ? "unknown"
      : reason === "NOT_UNDERSTOOD" && events.some((e) => sys.items.get(e.id)?.outcome === "cannot_decide" && isPaymentPending(e.meta.title)) ? "pending" : null,
  };
  const messages = events.filter((e) => e.type.startsWith("message.")).length;
  // Bookings (behind `reconcile`): a worth-knowing booking card names its day while that day is today or tomorrow. A label only.
  const booking = reason === "NOTICE_KNOW" ? bookingSoon(sys, sit, d.openForUser.notices) : null;
  const confirmed = confirmedDeadline(sys, sit, true);
  const deadline = confirmed ?? booking;
  const promise = promiseOf(sys, d, confirmed);
  const overdue = deadline !== null && deadline < sys.clock.now().slice(0, 10);
  return [{
    projectionVersion: PROJECTION_VERSION, situationId: sit.id, version: sit.version,
    section: judgment ? "Decide" : SECTION[reason], attentionLevel: LEVEL[level], reasonCode: reason,
    title: titleOf(sys, sit, d), reason: `${reasonText(sys, sit, reason, d, party.display, presented !== null, tier)}${booking ? ` It names ${day(booking)}.` : ""}`,
    currentState: [deadline && `${overdue ? "Was due" : "Due"} ${day(deadline)}`, messages ? plural(messages, "message") : plural(events.length, "item"), latest && `latest ${day(latest)}`].filter(Boolean).join(" · "),
    party, relationshipLabel, nextMoveOwner: OWNER[reason], dueAt: deadline, expiresAt: live?.expiresAt ?? null,
    freshness: fresh.freshness, verifiedUntil: fresh.verifiedUntil,
    preparedAction: presented && {
      proposalId: presented.id, proposalVersion: presented.version, contextVersion: sit.contextVersion, contentHash: presented.contentHash, intent: presented.intent,
      guardian: { verdict: presented.guardian.verdict, codes: presented.guardian.reasons.map((r) => r.code) },
      executableNow: [presented.action.accountId, ...presented.citedEvidence.map((e) => e.provider.accountId)].every((a) => sys.leases.isLive(a)),
    },
    primaryAction: primary, secondaryActions: secondary,
    correctionOptions: correctionsFor(sys, sit).map((c) => ({ correction: c, label: correctionLabel(c, reason === "OWN_ADDRESS_UNPROVEN", candidate), ...(sys.reconcile && c === "xaviour_got_this_wrong" ? { aspects: WRONG_ASPECTS.map((aspect) => ({ aspect, label: WRONG_ASPECT_LABEL[aspect] })) } : {}) })),
    ...(sys.userContext.incidents.has(sit.id) ? { remembered: "incident" as const } : {}),
    detailAvailable: true, liveNow: live,
    // Phase 6 (pilot owner only, sys.brief): the Brief reading's codes for the page's sentences; absent otherwise.
    ...(sys.brief ? { brief: withLikely(sys, sit.id, briefCardOf(sys, sit.id, deadline)) } : {}),
    sources: [...new Set(events.filter((e) => e.source !== "user").map((e) => SOURCE[e.source]))],
    activity: { messages, latestAt: latest },
    ...(ownerRepliedLast(events) ? { ownerRepliedLast: true } : {}),
    ...(vipCard(sys, events) ? { vip: true } : {}),
    waiting: waitingOf(sys, reason, d, party.display, events),
    recommendation: EMPTY_RECOMMENDATION,
    candidateSection: candidate,
    engagement, draft: draftOf(sys, sit, d, reason, engagement, presented !== null, onlyPossible, fresh.freshness, relationship?.basis ?? null),
    relationship,
    ...(promise ? { promise } : {}),
  }, ctx];
}

/** The owner's earliest open promise on this card, as a label and a confirmed day; null when the owner promised nothing open. */
function promiseOf(sys: Sys, d: Derived, due: string | null): { what: string; due: string | null } | null {
  const self = sys.graph.selfId();
  const c = d.openForUser.commitments.filter((x) => x.owner === self && x.status === "open")
    .sort((x, y) => sys.log.get(x.eventId).occurredAt.localeCompare(sys.log.get(y.eventId).occurredAt))[0];
  const what = c?.what.replace(/\s+/g, " ").replace(/[\s.!?]+$/, "").trim();
  return what ? { what: what.slice(0, 160), due } : null;
}

/** Follow-up policy for a person who has not answered the user's ask: after this long. Vendors and services: none. */
const FOLLOW_UP_MS = 7 * 24 * 3_600_000;

/** Did the owner send the newest email of these, after someone else had written? Pure; Gmail's SENT label decides. */
/** Release 114: is the card's newest message from someone else from a "never wait" person? */
export function vipCard(sys: Sys, events: readonly XEvent[]): boolean {
  if (!sys.vip?.size) return false;
  const last = events.filter((e) => e.source === "gmail" && !sys.graph.isSelf(e.meta.author)).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
  return Boolean(last) && isVip(sys.vip, last!.meta.author);
}
export function ownerRepliedLast(events: readonly XEvent[]): boolean {
  const mail = events.filter((e) => e.source === "gmail" && e.type.startsWith("message.")).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  return mail.length > 1 && mail.at(-1)!.type === "message.sent" && mail.some((e) => e.type !== "message.sent");
}
/**
 * Phase 3G: what a Waiting card states, from Xaviour's state only. `since` is the message that put the ball in their
 * court; `owed` is the ask's own label (the model's short label, never message text); `followUpAt` only where the
 * policy above applies, never invented from a body.
 */
function waitingOf(sys: Sys, reason: AttentionReason, d: Derived, who: string, events: XEvent[]): SituationProjection["waiting"] {
  if (reason === "WAITING_ON_OTHER") {
    const a = [...d.waitingOnOthers].sort((x, y) => sys.log.get(x.eventId).occurredAt.localeCompare(sys.log.get(y.eventId).occurredAt))[0];
    if (!a) return null;
    const since = sys.log.get(a.eventId).occurredAt;
    return { on: sys.graph.parties.get(a.to)?.display ?? who, since, owed: a.what, followUpAt: new Date(Date.parse(since) + FOLLOW_UP_MS).toISOString(), ref: partyRef(sys.session.tenantId, a.to) };
  }
  if (reason === "WAITING_ON_VENDOR") {
    const last = [...events].reverse().find((e) => e.source !== "user");
    return last ? { on: who, since: last.occurredAt, owed: "An update on the case", followUpAt: null } : null;
  }
  if (reason === "OWNED_BY_OTHER") { const last = events.at(-1); return last ? { on: "Someone else", since: last.occurredAt, owed: "The next step, as you said", followUpAt: null } : null; }
  return null;
}

/** Deterministic order inside a section: Live Now first, then due date, then the section's own priority, then newest. */
function order(a: SituationProjection, b: SituationProjection): number {
  const by = (x: SituationProjection) => [
    SECTIONS.indexOf(x.section), x.liveNow ? 0 : 1,
    x.section === "Today" ? (x.nextMoveOwner === "USER" ? 0 : 1) : x.section === "Decide" ? DECIDE_ORDER.indexOf(x.reasonCode) : 0,
  ];
  const ka = by(a), kb = by(b);
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
  if ((a.dueAt ?? "~") !== (b.dueAt ?? "~")) return (a.dueAt ?? "~").localeCompare(b.dueAt ?? "~");
  if ((a.activity.latestAt ?? "") !== (b.activity.latestAt ?? "")) return (b.activity.latestAt ?? "").localeCompare(a.activity.latestAt ?? "");
  return a.situationId.localeCompare(b.situationId, "en", { numeric: true });
}

/** The canvas: one header and every live (non-merged) Situation of the session, each exactly once, in order. */
export function projectCanvas(sys: Sys, session: Session): { header: ProjectionHeader; situations: SituationProjection[] } {
  refreshLive(sys);
  const situations = sys.store.all(session).filter((s) => s.state !== "merged").map((s) => projectSituation(sys, session, s.id)!).sort(order);
  const c = canvas(sys, session);
  const counts = Object.fromEntries(SECTIONS.map((s) => [s, situations.filter((x) => x.section === s).length])) as Record<Section, number>;
  const candidateCounts = { NOW: 0, DECIDE: 0, WAITING: 0, HANDLED: 0, WORTH_KNOWING: 0 } as Record<CandidateSection, number>;
  for (const s of situations) candidateCounts[s.candidateSection]++;
  // The sentence names the spaces the canvas shows, so "N need you now" in the header and in the Now space are one number.
  // (The v1 header keeps its key set: these counts stay internal; the canvas counts its cards itself.)
  const message = c.status === "NEEDS_YOU" ? needsYouSentence(candidateCounts) : c.message;
  const attention = Object.fromEntries(Object.entries(c.attention).map(([k, v]) => [LEVEL[k as Attention], v])) as Record<AttentionLevel, number>;
  const liveNow = situations.filter((s) => s.liveNow).map((s) => ({ ...s.liveNow!, situationId: s.situationId, title: s.title, party: s.party.display })).sort((a, b) => a.until.localeCompare(b.until));
  return {
    header: {
      projectionVersion: PROJECTION_VERSION, now: sys.clock.now(), status: c.status, message, counts, attention,
      sources: c.sources.map((s) => ({ source: SOURCE[s.source], state: s.state, asOf: s.asOf })), presences: c.presences, liveNow,
    },
    situations,
  };
}

/** The real-world action per obligation family, done on the sender's own site (never through a link or a reply). */
const OBLIGATION_ACT: Record<string, (org: string) => string> = {
  payment_failure: (o) => `Update the payment method on ${o}'s own site`,
  account_past_due: (o) => `Pay the overdue amount on ${o}'s own site`,
  suspension_risk: (o) => `Check your ${o} account on their own site and do what keeps it active`,
  security_violation: (o) => `Review the security finding in your ${o} account and fix it`,
  account_control_change: (o) => `Check the security settings of your ${o} account, and secure it if you did not make this change`,
  security_alert: (o) => `Review the sign-in or activity on ${o}'s own site, and secure the account if it wasn't you`,
  auth_security: (o) => `Review the sign-in or activity on ${o}'s own site, and secure the account if it wasn't you`,
  security_urgent: (o) => `Secure your ${o} account on their own site now: change the password and check recent activity`,
  payment_due: (o) => `Pay on ${o}'s own site`,
  payment_requested: (o) => `Pay on ${o}'s own site`,
};
/** Spelling of a closed code in plain words ("REQUIRE_USER" → "require user"). */
const words = (s: string) => s.replace(/_/g, " ").toLowerCase();
const DEFER_SAYS = "“Remind me tomorrow” brings it back in 24 hours.";
/**
 * One rule per reason code. Every sentence maps to a field on the card; nothing is inferred from a body or a model.
 * Shared by web and iOS so both show the same next move and the same consequence of approving.
 */
export function recommendationOf(c: Omit<SituationProjection, "recommendation">, todayIso: string, ownPromise = false, ctx: Partial<RecommendationContext> = {}): Recommendation {
  const who = c.party.display, due = c.dueAt ? day(c.dueAt) : null, late = c.dueAt !== null && c.dueAt < todayIso, p = c.preparedAction;
  const note = c.freshness.sourceState !== "current" ? "The source is not current, so Xaviour is working from its last successful read." : null;
  const r = (move: string, approve: string | null, extra: string | null = null): Recommendation => ({ move, approve, note: extra ?? note });
  const looking = "Opening shows the message. Nothing is drafted or sent.";
  // Recovery 2026-11-05: a list mailing written like personal mail expects no reply, whatever its call to action says.
  if (c.engagement === "unsolicited" && !p) return r(`Sent to a mailing list by ${senderOrg(c.party.display) || who}, which otherwise only sends you automated mail; no reply expected.`, c.primaryAction ? "Your choice is recorded; nothing is sent." : null);
  // An obligation is met in the sender's own system, never by an email reply: the action by family.
  const ob = ctx.obligation, act = ob && OBLIGATION_ACT[ob.family]?.(ob.org);
  switch (c.reasonCode) {
    case "OPEN_ASK":
      if (p) {
        const guard = p.guardian.verdict === "allow" || p.guardian.verdict === "ALLOW" ? null : `Guardian: ${words(p.guardian.verdict)}${p.guardian.codes.length ? ` (${p.guardian.codes.map(words).join(", ")})` : ""}.`;
        return r(`Review the reply Xaviour prepared for ${who} (${words(p.intent)}) and approve it.`,
          p.executableNow ? `Your approved text is sent as a reply to ${who}, once, after you confirm. Nothing leaves without that confirmation.` : "The reply cannot be sent until the source is current; approving keeps it ready.", guard ?? note);
      }
      if (ownPromise) return r(`You told ${who} you would do this. Do it, then choose “Already handled”.`, "Nothing is sent: a promise you made is kept by doing it, not by another email.");
      if (c.engagement === "uncertain" && c.draft.why === "RELATIONSHIP_UNKNOWN") return r(`${who} asked you${ctx.askWhat ? `: ${ctx.askWhat}` : " something"}. Xaviour couldn't check whether you've written to them before, so it drafts nothing. Decide whether it needs your answer.`, looking);
      if (c.engagement === "uncertain") return r(`${who} may be asking something; Xaviour isn't sure. Read it and tell Xaviour if it needs you.`, looking);
      if (c.engagement === "first_contact") return r(`First message from ${who}${ctx.askWhat ? `: ${ctx.askWhat}` : ""}. Decide whether it deserves your reply.`, "Opening shows the message. Xaviour does not draft a first reply to someone new; nothing is sent.");
      if (c.draft.state === "possible") return r(`Reply to ${who}. Open the card: Xaviour prepares the reply from what it verified.`, "Opening prepares a draft for your review. Nothing is sent without you.");
      return r(c.draft.why === "SOURCE_NOT_CURRENT" ? `Reply to ${who} yourself, or wait: Xaviour cannot prepare a reply while the source is not current.`
        : c.draft.why === "GUARDIAN" ? `Reply to ${who} yourself: the reply Xaviour prepared did not pass its checks.`
        : `Reply to ${who} yourself: Xaviour found nothing verified to answer with, so it will not draft this one.`, looking);
    case "DELIVERY_FAILED": return r("Your message did not arrive. Check the address and send it again, then tell Xaviour it is dealt with.", "“I’ve dealt with it” closes the card and Xaviour stops surfacing it. Nothing is sent.");
    case "NOTICE_ACTION": case "EVIDENCE_ACTION": case "USER_CLAIMED":
      if (act) return r(`${act}${due ? (late ? ` (it was due ${due})` : ` before ${due}`) : ""}, then tell Xaviour it is dealt with.`, "“I’ve dealt with it” closes the card and Xaviour stops surfacing it. Nothing is sent.");
      return r(due ? (late ? `This was due ${due}; act now, then tell Xaviour it is dealt with.` : `Act before ${due}, then tell Xaviour it is dealt with.`) : "Act on it in the sender's system, then tell Xaviour it is dealt with.",
        "“I’ve dealt with it” closes the card and Xaviour stops surfacing it. Nothing is sent.");
    case "DEFER_DUE": return r("You set this aside and it is back. Decide now, or ask for it again tomorrow.", `“Done” closes it; ${DEFER_SAYS}`);
    case "CONFIRM_SUGGESTED": case "CONFIRM_NOTICE_SETTLED": return r("The sender's later message suggests this is settled. Confirm it, or say it is still open.", "“Yes, it’s settled” moves it to Handled; “Still open” keeps it in Now.");
    case "NOT_UNDERSTOOD":
      // A payment still processing is said as pending (the subject's own word), never as paid, due or settled.
      if (ctx.payment === "pending") return r("The subject says a payment is pending, not completed. Open the message to check its status.", "“I’ve read it” tells Xaviour you have seen it; the card leaves Decide. Nothing else changes.");
      return r("Xaviour could not read this message, so it will not judge it. Read it yourself.", "“I’ve read it” tells Xaviour you have seen it; the card leaves Decide. Nothing else changes.");
    case "SEND_OUTCOME": return r("A send’s outcome is unknown. Check your Sent folder and tell Xaviour what you find.", "Your answer settles the record; nothing is re-sent on its own.");
    case "NOTICE_KNOW": case "NOTICE_SETTLEMENT_HINTED": case "PAYMENT_VERIFIED_RECEIVED": case "READ_AWAITING_DISMISS":
      // A bill due soon and a security alert are conditional obligations: say what to do, and when it does not apply.
      // A deposit asked for names a day only from evidence (a confirmed deadline, or the subject's own "due in N days").
      if (act && c.reasonCode === "NOTICE_KNOW" && ob!.family === "payment_requested") { const by = due ?? (ob!.dueSoon ? day(ob!.dueSoon) : null); return r(`${act}${by ? ` before ${by}` : ""}, if it is still owed.`, "“Got it” files it under Handled."); }
      if (act && c.reasonCode === "NOTICE_KNOW") return r(ob!.family === "payment_due" ? `${act} before ${due ?? (ob!.dueSoon ? day(ob!.dueSoon) : "it is due")}, unless it is paid automatically.` : `${act}.`, "“Got it” files it under Handled.");
      // A payment notice that proves no status is not "nothing to do": the user looks; nothing says it is owed or paid.
      if (ctx.payment === "unknown" && c.reasonCode === "NOTICE_KNOW") return r("Open the message to check whether anything is still owed.", "“Got it” files it under Handled.");
      return r("Nothing to do; worth knowing.", "“Got it” files it under Handled.");
    case "EVENT_UPCOMING": return r(due ? `Keep ${due} free. Chrono marks it passed afterwards.` : "Keep the time free. Chrono marks it passed afterwards.", "“Got it” files it; the event stays in your calendar.");
    case "WAITING_ON_OTHER": case "WAITING_ON_VENDOR": case "OWNED_BY_OTHER":
      return r(`Their move. Scribe watches for ${who}'s reply${c.waiting?.followUpAt ? ` and would follow up on ${day(c.waiting.followUpAt)}` : ""}; nudge from Orbit if it slips.`, "“Stop following” drops it from Waiting. Nothing is sent to them.");
    case "DEFERRED": return r("Held for later at your request. Xaviour brings it back when due.", "“Done” closes it now.");
    case "OWN_ADDRESS_UNPROVEN": case "USER_FLAGGED": case "AUTHORSHIP_DENIED": return r("Xaviour needs your word on this one; pick the answer that is true.", "Your answer corrects Xaviour’s understanding and re-files the card.");
    case "IN_FLIGHT": return r("A send you approved is being carried out and verified.", null);
    case "NOTICE_ACKNOWLEDGED": case "PERSON_NOTHING_OWED": case "EVENT_PASSED": case "NOTICE_SUPERSEDED": case "NOTICE_AGED": case "MACHINE_NO_CONSEQUENCE": case "OWN_MAIL": case "CLOSED":
      return r("Nothing is needed from you.", c.primaryAction ? "Your choice is recorded; nothing is sent." : null);
  }
}
