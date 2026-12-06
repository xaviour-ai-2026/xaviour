/**
 * "It was me", remembered for ONE incident (first learning increment, 2026-11-12; behind `reconcile`).
 * When the user answers a sign-in alert with "It was me" and the alert names exactly one explicit incident reference
 * ("incident 48213977"), that answer also covers later mail about the SAME incident, so Xaviour does not ask again.
 * Same incident means all of: the same Situation, the same mailbox account, the same sender organisation, exactly that
 * one reference in the subject, the SAME WORDS as an alert the user answered (a "Reminder:" or "Re:" in front aside: a
 * password change or a second sign-in under the same number is another event), no notice family the user did not see,
 * nothing that asks the user to act (payment, suspension, lost account control, "unauthorized"), no body evidence of
 * an action, a deadline or a payment, and within 30 days of the alert. Anything else is judged afresh
 * and ends the answer: when identity is in doubt, the user is asked. Nothing here speaks for a sender, a domain or a
 * kind of notice, and an alert with no reference is never remembered (its repeat may be a new sign-in).
 * Content-free: ids, an organisation host, a reference token and family codes. Rebuilt on replay from the journaled tap.
 */
import { classifyAutomated, demandOf, noticeFamiliesOf, referencesOf, securityTierOf, senderOrg } from "./consequence.ts";
import type { Derived } from "./derive.ts";
import type { Sys } from "./system.ts";
import { isAutomatedEvent } from "./trust.ts";
import type { XEvent } from "./types.ts";
import type { IncidentAck } from "./userContext.ts";

const INCIDENT_MS = 30 * 24 * 3_600_000;

/** What "It was me" on this card would be remembered as, or null when the card names no single incident. Read BEFORE the card is closed. */
export function incidentOf(sys: Sys, situationId: string, d: Derived): IncidentAck | null {
  const open = d.openForUser.notices, events = open.map((n) => sys.log.get(n.eventId));
  const one = <T>(xs: T[]) => (new Set(xs).size === 1 ? xs[0]! : null);
  const accountId = one(events.map((e) => e.providerRef.accountId)), org = one(events.map((e) => senderOrg(e.meta.author)));
  // Every acknowledged alert names the one reference, and nothing else: two numbers are two possible incidents.
  const refs = events.map((e) => referencesOf(e.meta.title ?? ""));
  const ref = refs.every((r) => r.length === 1) ? one(refs.flat()) : null;
  if (!accountId || !org || !ref) return null;
  return { accountId, org, ref, families: [...new Set(open.flatMap((n) => n.families))], until: new Date(Math.max(...events.map((e) => Date.parse(e.occurredAt))) + INCIDENT_MS).toISOString(), alerts: events.map((e) => e.id), seen: sys.correlator.eventsOf(situationId).map((e) => e.id) };
}

/** A subject reduced to its words: case, punctuation and a leading "Reminder:", "Re:" or "Fwd:" do not make another event. */
const wordsOf = (title: string) => title.toLowerCase().replace(/^\s*((reminder|re|fwd?)\s*:\s*)+/, "").replace(/[^a-z0-9]+/g, " ").trim();

/** Is this later message more of the incident the user already answered? Every doubt is a no. */
function covers(sys: Sys, a: IncidentAck, e: XEvent): boolean {
  const title = e.meta.title ?? "", refs = referencesOf(title);
  if (e.type !== "message.received" || !isAutomatedEvent(sys.graph, e) || e.providerRef.accountId !== a.accountId || senderOrg(e.meta.author) !== a.org) return false;
  if (refs.length !== 1 || refs[0] !== a.ref || e.occurredAt > a.until) return false;
  // The alert itself, repeated: not another thing that happened under the same number.
  if (!a.alerts.some((id) => wordsOf(sys.log.get(id).meta.title ?? "") === wordsOf(title))) return false;
  // Its body, where one was read: any reader saying act, the user's move, a deadline or a payment is never covered.
  const said = (sys.evidence.get(e.id) ?? []).some((c) => c.predicate === "deadline" || c.predicate === "payment_status"
    || (c.predicate === "action_required" && [c.readings.deterministic, c.readings.model].some((v) => v === "yes" || v === "conditional"))
    || (c.predicate === "next_move" && [c.readings.deterministic, c.readings.model].includes("user")));
  if (said) return false;
  // Its families as the rules read them, from the stored notice and from the subject: nothing new, nothing that asks to act.
  const stored = (sys.items.get(e.id)?.items ?? []).flatMap((i) => (i.kind === "notice" ? i.families : []));
  const families = [...new Set([...stored, ...noticeFamiliesOf(title, classifyAutomated(title).families)])];
  return families.every((f) => a.families.includes(f)) && (families.length === 0 || demandOf(families) !== "act") && securityTierOf(title, families) !== "urgent";
}

/** Events that arrived after the answer, in this Situation. */
const arrivedAfter = (sys: Sys, situationId: string, a: IncidentAck) => sys.correlator.eventsOf(situationId).filter((e) => e.source !== "user" && !a.seen.includes(e.id));

/**
 * Does the user's answer still speak for everything in this Situation? Called by the orchestrator when new mail lands
 * in a card the user closed. If anything that arrived since is not the same incident, the answer is dropped for good.
 */
export function incidentHolds(sys: Sys, situationId: string, regrouped = false): boolean {
  const a = sys.userContext.incidents.get(situationId);
  if (!a) return false;
  if (!regrouped && arrivedAfter(sys, situationId, a).every((e) => covers(sys, a, e))) return true;
  sys.userContext.incidents.delete(situationId);
  return false;
}

/** Later messages the user's "It was me" covers, by event id (their notices read as acknowledged). Undefined when there is none. */
export function sameIncidentEvents(sys: Sys): Set<string> | undefined {
  if (!sys.userContext.incidents.size) return undefined;
  const out = new Set<string>();
  for (const [sid, a] of sys.userContext.incidents) if (sys.store.has(sid)) for (const e of arrivedAfter(sys, sid, a)) if (covers(sys, a, e)) out.add(e.id);
  return out;
}
