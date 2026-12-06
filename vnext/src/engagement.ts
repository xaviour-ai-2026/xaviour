/**
 * Engagement (recovery 2026-11-05, "decisions, not email"): how the user stands with whoever is behind a Situation,
 * computed only from signals Xaviour already holds: the relationship class, whether the user has ever written to that
 * person or their organisation (their proven Sent mail or their "I wrote this"), who wrote last, a named ask versus a
 * possible one, machine mail, and what else the sender's organisation sends. "Unanswered" is not "needs a reply" and
 * "unknown sender" is not spam: a first message from someone new is the user's call, a mailing-list invitation
 * expects no reply, and an obligation is met in the sender's own system, never by email.
 * Pure reads over the event log, the party graph, derived items and the cached Sent lookups (src/sentLookup.ts, filled
 * only by an ingest run). Nothing is stored here; no model is asked; no provider is called.
 */
import { securityTierOf, senderOrg, type SecurityTier } from "./consequence.ts";
import type { Derived } from "./derive.ts";
import type { EventLog } from "./eventLog.ts";
import type { Sys } from "./system.ts";
import { isAutomatedEvent, verifiedFromSelf } from "./trust.ts";
import type { XEvent } from "./types.ts";

export type Engagement = "unsolicited" | "first_contact" | "established" | "replied" | "notice" | "obligation" | "uncertain" | "own";

/** Shared mail providers: one person writing from gmail.com says nothing about anyone else at gmail.com. */
const FREEMAIL_RE = /^(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|aol|proton|protonmail|pm|gmx|web|mail|zoho|yandex|fastmail|hey)\.[a-z.]+$/;
/** The organisation an address belongs to, or null for a shared mail provider (no organisation to judge). */
export function orgOf(address: string): string | null {
  const org = senderOrg(address);
  return org && !FREEMAIL_RE.test(org) ? org : null;
}

/** Who the user has written to, and what each organisation sends, built once per log and extended as the log grows. */
interface Index { seen: number; authored: number; selfOrgs: Set<string>; sentParties: Set<string>; sentOrgs: Set<string>; machine: Map<string, number>; humanAuthors: Map<string, Set<string>>; humanEvents: string[] }
const INDEX = new WeakMap<EventLog, Index>();

function indexOf(sys: Sys): Index {
  let idx = INDEX.get(sys.log);
  // The user's "I wrote this" can turn an old message into theirs: start over (rare; the log itself is append-only).
  if (!idx || idx.authored !== sys.userContext.authored.size) {
    idx = { seen: 0, authored: sys.userContext.authored.size, selfOrgs: new Set(), sentParties: new Set(), sentOrgs: new Set(), machine: new Map(), humanAuthors: new Map(), humanEvents: [] };
    INDEX.set(sys.log, idx);
  }
  const events = sys.log.events;
  // The user's own organisations (their confirmed addresses, shared mail providers aside): colleagues are not strangers.
  if (idx.seen < events.length || idx.seen === 0) idx.selfOrgs = new Set(sys.graph.identitiesOf(sys.graph.selfId()).map(orgOf).filter((o): o is string => o !== null));
  for (; idx.seen < events.length; idx.seen++) {
    const e = events[idx.seen]!;
    if (!e.type.startsWith("message.") || e.source === "user") continue;
    if (verifiedFromSelf(sys.graph, e) || sys.userContext.authored.has(e.id)) {
      for (const p of e.meta.participants) {
        if (sys.graph.isSelf(p)) continue;
        idx.sentParties.add(sys.graph.resolve(p).id);
        const o = orgOf(p); if (o) idx.sentOrgs.add(o);
      }
      continue;
    }
    if (sys.graph.isSelf(e.meta.author)) continue; // the user's address, unproven: nobody's word about an organisation
    const o = orgOf(e.meta.author);
    if (!o) continue;
    if (isAutomatedEvent(sys.graph, e)) idx.machine.set(o, (idx.machine.get(o) ?? 0) + 1);
    else {
      const authors = idx.humanAuthors.get(o) ?? new Set<string>();
      authors.add(e.meta.author.trim().toLowerCase());
      idx.humanAuthors.set(o, authors);
      idx.humanEvents.push(e.id);
    }
  }
  return idx;
}

/**
 * Has the user ever written to this person, or to anyone at their organisation (shared mail providers: the person
 * only), or are they at the user's own organisation? Only mail in the log counts: history before the first sync is unseen.
 */
export function userWroteTo(sys: Sys, address: string): boolean {
  const idx = indexOf(sys);
  const o = orgOf(address);
  return idx.sentParties.has(sys.graph.resolve(address).id) || (o !== null && (idx.sentOrgs.has(o) || idx.selfOrgs.has(o)));
}

/**
 * How the user knows this address (recovery 2026-11-05), strongest first:
 *   same_org  the user's own organisation (a confirmed address of theirs shares it; shared mail providers aside)
 *   recent    the user wrote to them, or to their organisation, in the mail Xaviour has synced
 *   contact   a relationship class Xaviour holds (seeded or confirmed): customer, team, personal, vendor…
 *   history   not in the synced mail, but Gmail's Sent holds mail to them (the cached Sent lookup)
 *   none      never, as far as Xaviour can see (the lookup said so recently; or no lookup exists in this build)
 *   unknown   Xaviour could not check: no lookup yet, an expired "never", or the lookup failed. Never read as "never".
 */
export type RelationshipBasis = "same_org" | "recent" | "contact" | "history" | "none" | "unknown";
export function relationshipOf(sys: Sys, address: string): RelationshipBasis {
  const idx = indexOf(sys);
  const o = orgOf(address);
  if (o !== null && idx.selfOrgs.has(o)) return "same_org";
  const party = sys.graph.resolve(address);
  if (idx.sentParties.has(party.id) || (o !== null && idx.sentOrgs.has(o))) return "recent";
  if (sys.graph.classOf(party.id) !== "unknown_external") return "contact";
  return sys.sentHistory ? sys.sentHistory.basisOf(address, sys.clock.nowMs()) : "none";
}

/**
 * A first contact: a person Xaviour does not know (no relationship class) whom the user has never written to, nor
 * anyone at their organisation, in the synced mail or (when looked up) in Gmail's Sent. Their ask is the user's call
 * to evaluate, not a reply to draft. "unknown" counts here too, so nothing is drafted to someone Xaviour could not
 * check; engagementOf then says "uncertain", never "first contact".
 */
export function isFirstContact(sys: Sys, e: XEvent): boolean {
  const basis = relationshipOf(sys, e.meta.author);
  return basis === "none" || basis === "unknown";
}

/** Does the subject contain one of the user's own confirmed addresses, as a whole address? */
function namesUser(sys: Sys, subject: string): boolean {
  const s = subject.toLowerCase();
  return sys.graph.identitiesOf(sys.graph.selfId()).some((a) => a.includes("@") && addressPattern(a).test(s));
}
// XAV-71 (release 104): the pattern for one address is built once, not on every turn for every message. Same pattern.
const PATTERNS = new Map<string, RegExp>();
function addressPattern(a: string): RegExp {
  let re = PATTERNS.get(a);
  if (!re) {
    re = new RegExp(`(^|[^a-z0-9._%+-])${a.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9-]|\\.[a-z0-9])`);
    if (PATTERNS.size >= 1_000) PATTERNS.clear();
    PATTERNS.set(a, re);
  }
  return re;
}

/**
 * Audit fix 2 (broadcast guard): a "human" message written like personal mail (a first name, no unsubscribe header)
 * from an organisation that otherwise only sends the user machine mail, from someone Xaviour does not know and whose
 * organisation the user never wrote to. Its call to action ("can you make it?") was sent to a list: no reply is owed.
 */
function unsolicited(sys: Sys, idx: Index, e: XEvent): boolean {
  const o = orgOf(e.meta.author);
  if (!o || (idx.machine.get(o) ?? 0) < 1) return false;
  // Owner pilot (reconcile), audit 12 Nov 2026: a message whose subject names one of the user's own addresses was
  // addressed to them (a calendar invitation names its invitee); a list mailing never does. Not a broadcast.
  if (sys.reconcile && namesUser(sys, e.meta.title ?? "")) return false;
  const others = [...(idx.humanAuthors.get(o) ?? [])].filter((a) => a !== e.meta.author.trim().toLowerCase());
  return others.length === 0 && isFirstContact(sys, e);
}

/** Every message in the log that is such a broadcast (see `unsolicited`), by event id. Read by derive.ts through the marks. */
export function unsolicitedEvents(sys: Sys): Set<string> {
  const idx = indexOf(sys);
  return new Set(idx.humanEvents.filter((id) => unsolicited(sys, idx, sys.log.get(id))));
}
export const isUnsolicited = (sys: Sys, e: XEvent): boolean => unsolicited(sys, indexOf(sys), e);

/**
 * Families that are the user's obligation in the sender's own system. "act" families always; four "know" families
 * (a bill due soon, a deposit asked for, a security alert, a sign-in notice) only while the card is still worth knowing, because each is
 * conditional ("unless it is paid automatically", "if it wasn't you"); the two security ones only in security tier
 * (ii), "review": a confirmation of the user's own change (tier iii) owes nothing. Highest stake first.
 */
const OBLIGATION = ["payment_failure", "account_past_due", "suspension_risk", "security_violation", "account_control_change", "security_urgent", "security_alert", "auth_security", "payment_due", "payment_requested"];
const KNOW_OBLIGATION = new Set(["security_alert", "auth_security", "payment_due", "payment_requested"]);
const SECURITY_KNOW = new Set(["security_alert", "auth_security"]);
const NOTICE_REASONS = new Set(["NOTICE_ACTION", "CONFIRM_NOTICE_SETTLED", "EVIDENCE_ACTION", "USER_CLAIMED", "DEFER_DUE"]);
/** The obligation this card is about, or null: an open notice of an obligation family on a card that still asks for it. */
export function obligationOf(sys: Sys, d: Derived, reason: string): { family: string; eventId: string } | null {
  for (const family of OBLIGATION) {
    const n = d.openForUser.notices.find((x) => x.families.includes(family));
    if (!n) continue;
    if (NOTICE_REASONS.has(reason)) return { family, eventId: n.eventId };
    if (reason === "NOTICE_KNOW" && KNOW_OBLIGATION.has(family) && (!SECURITY_KNOW.has(family) || securityTierOfCard(sys, d) === "review")) return { family, eventId: n.eventId };
  }
  return null;
}

const TIER_RANK: Record<SecurityTier, number> = { urgent: 3, review: 2, info: 1 };
/** The strongest security tier among the card's open notices (consequence.ts securityTierOf), or null for none. */
export function securityTierOfCard(sys: Sys, d: Derived): SecurityTier | null {
  let best: SecurityTier | null = null;
  for (const n of d.openForUser.notices) {
    const t = securityTierOf(sys.log.get(n.eventId).meta.title, n.families);
    if (t && (!best || TIER_RANK[t] > TIER_RANK[best])) best = t;
  }
  return best;
}

/**
 * The engagement class of a Situation. `onlyPossible`: what is open is a possible ask only (the pre-analysis saw one,
 * the reading named none). Order matters: an obligation outranks the sender; a broadcast outranks "who is this".
 */
export function engagementOf(sys: Sys, d: Derived, events: XEvent[], reason: string, onlyPossible: boolean): Engagement {
  if (obligationOf(sys, d, reason)) return "obligation";
  const others = events.filter((e) => e.source !== "user" && !verifiedFromSelf(sys.graph, e) && !sys.graph.isSelf(e.meta.author));
  if (!others.length) return "own";
  if (others.every((e) => isAutomatedEvent(sys.graph, e))) return "notice";
  const people = others.filter((e) => e.type.startsWith("message.") && !isAutomatedEvent(sys.graph, e));
  const latest = [...people].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).at(-1);
  if (latest && isUnsolicited(sys, latest)) return "unsolicited";
  if (onlyPossible) return "uncertain";
  const self = sys.graph.selfId();
  const owed = d.openForUser.asks.length + d.openForUser.commitments.length + d.openForUser.possibleAsks.length;
  const answered = d.asks.some((a) => a.to === self && a.status === "answered_by_user") || d.possibleAsks.some((p) => p.to === self && p.status === "answered_by_user");
  if (!owed && (d.handedBack.length > 0 || d.askedBack.length > 0 || answered)) return "replied";
  if (!latest || !isFirstContact(sys, latest)) return "established";
  // Xaviour could not check whether the user ever wrote to them: an honest "not sure", never "first contact".
  return relationshipOf(sys, latest.meta.author) === "unknown" ? "uncertain" : "first_contact";
}
