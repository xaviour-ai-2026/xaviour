/**
 * What the Brief page needs about one card, from the Brief reading (Phase 6, pilot owner only, 16 Nov 2026).
 * The newest message of the card that the Brief shadow read gives the closed codes; the owner's memory rules are
 * applied on top (src/brief/memoryRules.ts, with its safety floor). The page writes its sentences from these codes with
 * fixed templates; nothing here is a model's wording. Absent (null) when no message of the card was read: the page then
 * falls back to the engine's own level and title, so nothing disappears for lack of a reading.
 * Routine rule (owner's decision, 16 Nov 2026: "fixed rule on top", not a prompt change): a notice, circular or offer
 * the reading put in "needs you" is lowered to "worth knowing" (Quietly noted) when nobody is waiting and nothing is
 * due in the next 14 days, e.g. a product retirement months away. It never lowers (review of PR 18): high stakes, a
 * payment, a financial or legal consequence, a loss of access without a stated date beyond 14 days, a card the
 * engine itself dates within 14 days, or an unreadable date. The safety floor and memory rules still come first.
 */
import type { Sys } from "../system.ts";
import { applyMemory, isVip, senderDomainOf } from "./memoryRules.ts";

export interface BriefCardView {
  /** After memory rules. */
  tier: string;
  /** The reading's own tier, before memory rules. */
  readTier: string;
  kind: string; action: string; deadline: string | null; consequence: string; stakes: string;
  settles: string; timelyKind: string; timelyMoment: string | null;
  /** Set when a memory rule moved it, or when the safety floor kept it in front of the owner. */
  memory: "moved" | "held_by_floor" | null;
  /** Set when the routine rule lowered a "needs you" notice to "worth knowing". */
  routine?: true;
  /** Release 103: how sure the reading was of its tier ("clear" | "likely" | "guess"); a guess is asked, not assumed. */
  confidence?: string;
  /** A later message from the same organisation that reads as settling this card (likelySettled.ts); the page asks. */
  likely?: { at: string; title: string; eventId: string };
}

const ROUTINE_KINDS = new Set(["circular_or_notice", "marketing"]);
const DAYS_14 = 14 * 24 * 3_600_000;
/** The routine rule, pure: true when this "needs you" reading is a notice with nothing due soon and nobody waiting. */
export function routineNotice(r: { tier: string; kind: string; consequence: string; deadline: string | null; memory: string | null; stakes?: string; action?: string; engineDue?: string | null }, nowMs: number): boolean {
  if (r.tier !== "needs_owner" || r.memory === "held_by_floor" || !ROUTINE_KINDS.has(r.kind)) return false;
  if (r.stakes === "high" || r.action === "pay" || r.consequence === "a_person_is_waiting" || r.consequence === "financial_or_legal") return false;
  const dayOf = (d: string | null | undefined) => (d ? (/^\d{4}-\d{2}-\d{2}/.test(d) ? Date.parse(`${d.slice(0, 10)}T23:59:59Z`) : NaN) : null);
  const own = dayOf(r.deadline), engine = dayOf(r.engineDue);
  if (Number.isNaN(own) || Number.isNaN(engine)) return false; // a date it cannot read is never "nothing due"
  const soon = (t: number | null) => t !== null && t <= nowMs + DAYS_14;
  if (soon(own) || soon(engine)) return false;
  // Losing access is routine only when the notice names a date beyond the window (a dated retirement), never undated.
  if (r.consequence === "service_or_access_loss" && own === null) return false;
  return true;
}

export function briefCardOf(sys: Sys, situationId: string, engineDue: string | null = null): BriefCardView | null {
  if (!sys.brief?.size) return null;
  const read = sys.correlator.eventsOf(situationId).filter((e) => sys.brief!.has(e.id)).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
  if (!read) return null;
  const b = sys.brief.get(read.id)!;
  const m = applyMemory({ tier: b.tier, kind_of_thing: b.kindOfThing, stakes: b.stakes, consequence_if_ignored: b.consequence ?? "none" }, senderDomainOf(read.meta.author), isVip(sys.vip, read.meta.author) ? [] : sys.memoryRules ?? []);   // release 114: no rule lowers a "never wait" person
  const memory = m.heldByFloor ? "held_by_floor" as const : m.ruleId ? "moved" as const : null;
  const routine = routineNotice({ tier: m.tier, kind: b.kindOfThing, consequence: b.consequence ?? "none", deadline: b.deadline ?? null, memory, stakes: b.stakes, action: b.action ?? "none", engineDue }, sys.clock.nowMs());
  return {
    ...(b.confidence ? { confidence: b.confidence } : {}),
    tier: routine ? "worth_knowing" : m.tier, readTier: b.tier, kind: b.kindOfThing, action: b.action ?? "none", deadline: b.deadline ?? null, consequence: b.consequence ?? "none", stakes: b.stakes,
    settles: b.settles ?? "no", timelyKind: b.timelyKind, timelyMoment: b.timelyMoment, memory,
    ...(routine ? { routine: true as const } : {}),
  };
}
