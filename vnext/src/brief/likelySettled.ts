/**
 * Cross-card "Likely settled" (owner-approved plan, 16 Nov 2026, items A and B). The engine settles a matter only inside
 * one card; a reminder in one thread and the confirmation in another (Ryanair: "your balance is due" from
 * service.ryanairemail.com on 7 Nov, the itinerary from ryanair.com on 10 Nov) never met. This finds, for an open card
 * that asks the owner to pay or act, a LATER message from the same organisation that reads as a confirmation, and names
 * it. It never closes anything: the page asks "Settled / Still open" and the owner's tap decides.
 *   organisation  orgAlias(): the sending host without mail-infrastructure labels, then the registrable name without a
 *                 mail-sending suffix ("service.ryanairemail.com" and "itinerary@ryanair.com" are both "ryanair").
 *                 Used here and for names only; the correlator's grouping is unchanged (stored cards keep their anchors).
 *   confirmation  the Brief reading says it settles an earlier matter, or it is a booking/payment notice with nothing to
 *                 do, or its subject says confirmed / itinerary / receipt / paid. A subject that is itself a reminder
 *                 (due, overdue, failed, action required) never counts.
 *   topic         (release 101) the confirmation must be about the same kind of matter as the ask: money with money,
 *                 meetings with meetings, sign-in and verification with themselves (topicsOf below).
 * Pure over the system, for tests.
 */
import { orgOf } from "../engagement.ts";
import type { Sys } from "../system.ts";
import type { XEvent } from "../types.ts";

const SLD = /^(co|com|org|net|gov|ac|edu)$/;
const MAIL_SUFFIX = /(e?mail|mails|mailer|news|notify|notifications|info|marketing|comms|messages)$/;
/** The organisation behind an address, for matching across threads: "no-reply@service.ryanairemail.com" → "ryanair". */
export function orgAlias(address: string): string {
  // A shared mail provider (gmail.com, outlook.com, proton.me…) is no organisation: one person there says nothing about
  // anyone else there (review of PR 19), so it has no alias and nothing is matched across its senders.
  const org = orgOf(address);
  if (!org) return "";
  const labels = org.split(".").filter(Boolean);
  if (labels.length < 2) return labels[0] ?? "";
  const twoLevel = labels.length >= 3 && SLD.test(labels.at(-2)!) && labels.at(-1)!.length === 2;
  let core = labels.at(twoLevel ? -3 : -2)!;
  // "service" or "booking" in front of the brand is a mail host too ("service.ryanairemail.com" → "ryanairemail" → "ryanair").
  if (core.length > 6 && MAIL_SUFFIX.test(core) && core.replace(MAIL_SUFFIX, "").length >= 3) core = core.replace(MAIL_SUFFIX, "");
  return core;
}

// "confirmed" or "confirmation", never the bare verb: "Please confirm your email" asks, it does not settle (review of PR 19).
const CONFIRMS = /\b(confirmed|confirmation|itinerary|receipt|paid|payment (received|successful)|thank(s| you) for your (order|payment|booking|purchase)|e-?ticket|boarding pass)\b/i;
const REMINDS = /\b(reminder|due|overdue|failed|declined|action required|unpaid|outstanding|final notice|please|verify|can you|needs? your)\b/i;
// Release 101: "verify_or_decide" asks too (a balance reminder can be read that way), and a card with no reading at all
// asks when its subject does. The topic guard below keeps the wider net from pairing unrelated matters.
const ASKS = new Set(["pay", "respond_or_act", "verify_or_decide"]);
const ASK_SUBJECT = /\b(due|reminder|overdue|unpaid|outstanding|balance|action required|verify|please (pay|confirm|complete|respond|reply))\b/i;

/* Topic guard (release 101): the confirmation must be about the same kind of matter as the ask. An interview
   confirmation never settles an account verification from a sister domain (aws.amazon.com vs developer.amazon.com).
   A reading's kind decides when it is specific; otherwise (a person's message, "other", no reading) the subject's words. */
type Topic = "money" | "meeting" | "identity" | "delivery" | "document" | "notice";
const KIND_TOPIC: Record<string, Topic> = {
  payment_or_invoice: "money", subscription_or_renewal: "money", booking_or_travel: "money",
  appointment_or_event: "meeting", invitation: "meeting",
  identity_or_verification: "identity", security_alert: "identity",
  delivery: "delivery", statement_or_document: "document", circular_or_notice: "notice",
};
const WORD_TOPIC: [Topic, RegExp][] = [
  ["money", /\b(pay|paid|payment|invoice|receipt|balance|bill|billing|subscription|renew(al)?|order|purchase|booking|reservation|itinerary|flight|e-?ticket|boarding pass|refund|charge|instal?ment|deposit)\b/i],
  ["meeting", /\b(interview|meeting|appointment|call|invitation|invite|event|webinar|session)\b/i],
  ["identity", /\b(verify|verified|verification|password|sign[- ]?in|log[- ]?in|security|identity|two-factor|2fa)\b/i],
];
/** The topics a message is about: its reading's kind when specific, else the subject's words. Empty = unknown. */
function topicsOf(sys: Sys, e: XEvent): Set<Topic> {
  const b = sys.brief?.get(e.id), t = KIND_TOPIC[b?.kindOfThing ?? ""];
  const out = new Set<Topic>(t ? [t] : WORD_TOPIC.filter(([, re]) => re.test(e.meta.title)).map(([k]) => k));
  if (b?.action === "pay") out.add("money");   // a statement asking for its balance is about money too
  return out;
}
// When either side has no topic, the later subject must itself say it confirms (confirmed, receipt, itinerary…) and
// share a meaningful word with the ask ("Submission … started" and "Submission confirmed"): five letters or more, not
// filler, never the owner's own name or the organisation's.
const FILLER = new Set(["action", "required", "reminder", "complete", "please", "update", "updates", "important", "notice", "about", "there", "their", "today", "thanks", "hello", "welcome", "account", "upcoming", "confirmed", "confirmation"]);
const words = (t: string, skip: Set<string>) => new Set((t.toLowerCase().match(/[\p{L}\p{N}]{5,}/gu) ?? []).filter((w) => !FILLER.has(w) && !skip.has(w)));
function sameTopic(sys: Sys, ask: XEvent, a: Set<Topic>, e: XEvent): boolean {
  const b = topicsOf(sys, e);
  if (a.size && b.size) return [...a].some((t) => b.has(t));
  if (!CONFIRMS.test(e.meta.title)) return false;
  const self = new Set([...(sys.graph.parties.get(sys.graph.selfId())?.display ?? "").toLowerCase().split(/\s+/), orgAlias(ask.meta.author)]);
  const mine = words(ask.meta.title, self);
  return [...words(e.meta.title, self)].some((w) => mine.has(w));
}

/** Does this message read as a confirmation that could settle an earlier ask from the same organisation? */
function confirms(sys: Sys, e: XEvent): boolean {
  if (REMINDS.test(e.meta.title)) return false;
  const b = sys.brief?.get(e.id);
  if (b?.settles === "yes") return true;
  // A delivery notice ("your parcel is on its way") never settles a bill; a booking or a payment notice with nothing to do can.
  if (b && ["booking_or_travel", "payment_or_invoice"].includes(b.kindOfThing) && (b.action ?? "none") === "none") return true;
  return CONFIRMS.test(e.meta.title);
}

export interface LikelySettled { eventId: string; at: string; title: string; org: string }

/* The confirmations, by organisation, built once per state of the log and the readings (the projection asks for every
   card on every list read; one pass over the log instead of one per card — review of PR 19). */
const INDEX = new WeakMap<Sys, { n: number; b: number; map: unknown; byOrg: Map<string, XEvent[]> }>();
function confirmationsByOrg(sys: Sys): Map<string, XEvent[]> {
  // The readings map itself is part of the key: a re-read replaces it with one of the same size (release 101).
  const n = sys.log.events.length, b = sys.brief?.size ?? 0, hit = INDEX.get(sys);
  if (hit && hit.n === n && hit.b === b && hit.map === sys.brief) return hit.byOrg;
  const byOrg = new Map<string, XEvent[]>();
  for (const e of sys.log.events) {
    if (e.source !== "gmail" || sys.graph.isSelf(e.meta.author) || !confirms(sys, e)) continue;
    const org = orgAlias(e.meta.author);
    if (org) (byOrg.get(org) ?? byOrg.set(org, []).get(org)!).push(e);
  }
  for (const list of byOrg.values()) list.sort((x, y) => x.occurredAt.localeCompare(y.occurredAt));
  INDEX.set(sys, { n, b, map: sys.brief, byOrg });
  return byOrg;
}

/** The messages in this card that ask, oldest first: those whose reading asks, or, when nothing here was read, whose subject does. */
function asksOf(sys: Sys, mine: XEvent[]): XEvent[] {
  const read = mine.filter((e) => sys.brief!.has(e.id));
  return read.length ? read.filter((e) => ASKS.has(sys.brief!.get(e.id)!.action ?? "none")) : mine.filter((e) => ASK_SUBJECT.test(e.meta.title));
}

/**
 * For an open card with a message that asks the owner to pay or act: the earliest later message from the same
 * organisation, about the same topic, that reads as a confirmation. It may sit in another card (the usual case) or in
 * this one when the engine did not settle it. Null otherwise.
 */
export function likelySettledBy(sys: Sys, situationId: string): LikelySettled | null {
  if (!sys.brief?.size || !sys.store.has(situationId)) return null;
  const sit = sys.store.get(situationId);
  if (sit.state === "resolved" || sit.state === "merged") return null;
  const mine = sys.correlator.eventsOf(situationId).filter((e) => e.source === "gmail" && !sys.graph.isSelf(e.meta.author)).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const asks = asksOf(sys, mine), newest = asks.at(-1);
  const org = newest ? orgAlias(newest.meta.author) : "";
  if (!newest || !org) return null;
  const topics = topicsOf(sys, newest);
  const confs = (confirmationsByOrg(sys).get(org) ?? []).filter((e) => !asks.includes(e) && sameTopic(sys, newest, topics, e));
  // The open stretch starts at the first ask after the last confirmation that came before the newest ask: October's bill,
  // October's receipt, then November's bill leaves only November's open (review of 101). A confirmation must follow it.
  const before = confs.filter((e) => e.occurredAt < newest.occurredAt).at(-1);
  const anchor = asks.find((a) => !before || a.occurredAt > before.occurredAt) ?? newest;
  const hit = confs.find((e) => e.occurredAt > anchor.occurredAt);
  return hit ? { eventId: hit.id, at: hit.occurredAt, title: hit.meta.title, org } : null;
}
