/**
 * Intake rules shared by the live runner, the replay and the frozen-baseline evaluation (Phase 3A attention work).
 * Decides, deterministically and before anything is understood, who sent an event: the user (any confirmed address),
 * a machine, or a person. Machines are judged from headers by src/consequence.ts; only people and the user's own
 * mail go to the extraction model.
 */
import { automatedOptions, isAutomatedEvent } from "../capabilities.ts";
import { classifyAutomated, isAutomatedAddress } from "../consequence.ts";
import type { Sys } from "../system.ts";
import { verifiedFromSelf } from "../trust.ts";
import type { IncomingEvent, XEvent } from "../types.ts";

/** Confirmed addresses of the user beyond the connected account. Only trusted provenance is accepted by the graph. */
export function seedSelf(sys: Sys, accountEmail: string, confirmed: string[] = []): { added: string[]; refused: string[] } {
  const self = sys.graph.add(accountEmail, "person", [accountEmail], "self", "deterministic");
  const added: string[] = [], refused: string[] = [];
  for (const a of confirmed) (sys.graph.addIdentity(self.id, a, "user_confirmed") === "refused" ? refused : added).push(a);
  return { added, refused };
}

export type Sender = "self" | "automated" | "person";
/** The pre-filter's category is one input; a machine local part ("testflight_no_reply") overrides a "human" guess. */
export function senderOf(sys: Sys, e: IncomingEvent, category: string): Sender {
  // "Self" needs the same proof as everywhere else (the mailbox's own Sent mail). A message that merely carries the
  // user's address falls through to the ordinary rules, so a notice forged "from" them is still judged as a notice.
  if (verifiedFromSelf(sys.graph, e as XEvent)) return "self";
  // The pre-filter's non-human categories, plus unmistakable machine local parts it misses ("testflight_no_reply").
  // A role address (support@, info@) the pre-filter called human stays a person: their mail is read, not judged by subject.
  if ((category !== "human" && category !== "sent") || isAutomatedAddress(e.meta.author)) return "automated";
  return "person";
}

/** Mark the sender and tag the event with its content-free category. Call before the event is ingested. */
export function prepare(sys: Sys, e: IncomingEvent, category: string): Sender {
  const sender = senderOf(sys, e, category);
  if (sender === "automated") {
    // The party graph has one class per party, and the self party is never re-classed. An unproven message that
    // carries the user's address is marked per EVENT instead, and read by the header rules like any machine mail.
    const p = sys.graph.resolve(e.meta.author);
    if (sys.graph.classOf(p.id) === "unknown_external") sys.graph.claim(p.id, "automated", "deterministic");
  }
  // Set explicitly both ways: a marker left on a replayed row must not outlive a changed verdict.
  e.meta = { ...e.meta, descriptor: { ...(e.meta.descriptor ?? {}), automated: sender === "automated" } };
  e.meta = { ...e.meta, descriptor: { ...(e.meta.descriptor ?? {}), category } };
  return sender;
}

/** Automated events the header rules could not decide: the only automated mail a model is asked about. */
export function uncertainNotices(sys: Sys, events: XEvent[]): XEvent[] {
  return events.filter((e) => isAutomatedEvent(sys, e) && !sys.adjudications.has(e.id)
    && classifyAutomated(e.meta.title, automatedOptions(e)).cls === "AUTOMATED_UNCERTAIN");
}
