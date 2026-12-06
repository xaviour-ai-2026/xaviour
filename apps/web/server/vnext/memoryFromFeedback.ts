/**
 * Memory rules from the Dock's existing buttons (Brief wiring, phase 2, 16 Nov 2026; owner's choice "option 1").
 * Until the Brief page exists, the pilot owner trains memory with the Dock as it is:
 *   "Not important to me" on a card  -> remember "Not relevant": this sender, this kind of thing
 *   "Bring back" on that same card     -> forget the rule it created
 * Only for the one XAVIOUR_VNEXT_RECONCILE_USER pair. For everyone else these buttons behave exactly as before.
 * The kind comes from the Brief shadow's reading of the card's mail (migration 0024). A card the shadow never read
 * (anything from before 16 Nov 2026) gives "any" for that sender: the owner said the whole card was not important.
 * What a rule may never do is decided in vnext/src/brief/memoryRules.ts (the floor, personal mailbox providers).
 * Runs after the correction was applied and journaled; a failure here is logged by class and never changes the answer
 * the user already got.
 */
import { proposeRule, senderDomainOf } from "../../../../vnext/src/brief/memoryRules.ts";
import { situationKeyOf, type IdMap } from "../../../../vnext/src/state/durable.ts";
import type { Sys } from "../../../../vnext/src/system.ts";
import { briefUser } from "./gate";

/** The few store calls this needs, so it is testable without a database. */
export interface MemoryWriter {
  briefKindOf(eventIds: string[]): Promise<{ kind: string; stakes: string; consequence: string } | null>;
  addMemoryRule(r: { senderDomain: string; kind: string; situationKey: string | null }): Promise<void>;
  revokeMemoryRulesFrom(situationKey: string): Promise<number>;
}
export type MemoryOutcome = "off" | "ignored" | "remembered" | "not_offered" | "forgotten";

export async function memoryFromFeedback(user: { tenantId: string; userId: string }, writer: MemoryWriter, sys: Sys, ids: IdMap, verb: "decision" | "correction", situationId: string, body: Record<string, unknown>, env: Record<string, string | undefined> = process.env): Promise<{ outcome: MemoryOutcome; senderDomain?: string; kind?: string }> {
  if (!briefUser(user, env)) return { outcome: "off" };   // release 112: every Brief user, not only the reconciliation pilot
  if (verb !== "correction" || (body.correction !== "not_important" && body.correction !== "this_is_mine")) return { outcome: "ignored" };
  const key = situationKeyOf(sys, ids, situationId);
  if (!key) return { outcome: "ignored" };
  // Release 110: a rule is made only when the owner asked for one in so many words (the Brief's "Yes, remember that"
  // posts remember: true). A bare "not important" closes that one thread and teaches nothing: it used to make a rule
  // every time, sender-wide when the card had no reading, so "ignore this email" hid a whole sender (owner, 19 Nov).
  if (body.correction === "not_important" && body.remember !== true) return { outcome: "ignored" };
  if (body.correction === "this_is_mine") return (await writer.revokeMemoryRulesFrom(key)) > 0 ? { outcome: "forgotten" } : { outcome: "ignored" };
  // The newest message decides the sender: that is the one the card was about when the owner pressed the button.
  const events = [...sys.correlator.eventsOf(situationId)].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  const senderDomain = events.map((e) => senderDomainOf(e.meta.author)).find(Boolean) ?? "";
  const read = await writer.briefKindOf(events.flatMap((e) => (ids.toDurable.has(e.id) ? [ids.toDurable.get(e.id)!] : [])));
  const offer = proposeRule({ tier: "needs_owner", kind_of_thing: read?.kind ?? "any", stakes: read?.stakes ?? "ordinary", consequence_if_ignored: read?.consequence ?? "none" }, senderDomain);
  if (!offer) return { outcome: "not_offered", senderDomain };
  await writer.addMemoryRule({ senderDomain: offer.senderDomain, kind: offer.kind, situationKey: key });
  return { outcome: "remembered", senderDomain: offer.senderDomain, kind: offer.kind };
}
