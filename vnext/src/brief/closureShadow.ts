/**
 * Brief closure and lapse, measured in the shadow (Brief wiring, phase 3, 16 Nov 2026; owner's choice: extend, not rebuild).
 * The engine already closes matters in two tiers and lets them lapse (src/attention.ts):
 *   silent   the sender's own later word, read as "received" and not contradicted, closes it (NOTICE_SUPERSEDED, ...)
 *   ask      anything less certain asks "Later mail suggests it is settled. Is it?" (CONFIRM_NOTICE_SETTLED, ...)
 *   lapse    old notices age out unless a confirmed deadline is still ahead (confirmedDeadline in src/liveNow.ts)
 * This module says what the Brief reading would add, WITHOUT changing any of it yet:
 *   - settles_earlier "yes" + a shared reference to an earlier message from the same sender -> would close silently
 *   - settles_earlier "yes" without that                                                      -> would ask "Is it?"
 *   - a reading's deadline where the engine has no confirmed deadline                         -> would keep it from lapsing
 * Ingest counts where the two agree and where they differ, so false closures can be seen before anything changes.
 * "Shared reference" is strict on purpose: the engine's own body relation (same reference or same payment reference,
 * found by the deterministic reader) to an EARLIER message whose sender has the same organisation domain. A reading
 * that says it carries a reference but has no such relation is counted as unmatched, never as shared.
 * Pure reads over the engine's state; nothing is stored or changed.
 */
import { explainAttention, type AttentionReason } from "../attention.ts";
import { readMarkerOf } from "../evidence.ts";
import { confirmedDeadline } from "../liveNow.ts";
import type { Sys } from "../system.ts";
import { senderDomainOf } from "./memoryRules.ts";

export type Closure = "silent" | "ask" | "open";
const SILENT = new Set<AttentionReason>(["NOTICE_SUPERSEDED", "PAYMENT_VERIFIED_RECEIVED", "CLOSED"]);
const ASK = new Set<AttentionReason>(["CONFIRM_NOTICE_SETTLED", "CONFIRM_SUGGESTED", "NOTICE_SETTLEMENT_HINTED"]);

/** What the engine does with a Situation today, in the three closure terms. */
export function engineClosureOf(reason: AttentionReason): Closure { return SILENT.has(reason) ? "silent" : ASK.has(reason) ? "ask" : "open"; }

/** What the Brief reading would do: only a firm "yes" closes anything, and only a shared reference closes it silently. */
export function briefClosureOf(settles: string, sharedReference: boolean): Closure { return settles !== "yes" ? "open" : sharedReference ? "silent" : "ask"; }

export type ClosureComparison = "agree" | "brief_closes_engine_open" | "brief_closes_engine_asks" | "brief_asks_engine_open" | "engine_closes_brief_not" | "engine_asks_brief_open";
export function compareClosure(engine: Closure, brief: Closure): ClosureComparison {
  if (engine === brief) return "agree";
  if (brief === "silent") return engine === "open" ? "brief_closes_engine_open" : "brief_closes_engine_asks";
  if (engine === "silent") return "engine_closes_brief_not";
  return brief === "ask" ? "brief_asks_engine_open" : "engine_asks_brief_open";
}

/** The strict shared-reference test described above. */
export function sharedReferenceWithEarlier(sys: Sys, eventId: string): boolean {
  const ev = (id: string) => { try { return sys.log.get(id); } catch { return undefined; } }; // get throws for an unknown id
  const me = ev(eventId), domain = me ? senderDomainOf(me.meta.author) : "";
  if (!me || !domain) return false;
  return (readMarkerOf(sys, eventId)?.relations ?? []).some((r) => {
    const other = (r.kind === "same_reference" || r.kind === "same_payment_reference") ? ev(r.eventId) : undefined;
    return !!other && other.occurredAt < me.occurredAt && senderDomainOf(other.meta.author) === domain;
  });
}

export interface ClosureCounts { compared: number; agree: number; briefClosesEngineOpen: number; briefClosesEngineAsks: number; briefAsksEngineOpen: number; engineClosesBriefNot: number; engineAsksBriefOpen: number; referenceUnmatched: number }
export interface DeadlineCounts { engineHasDeadline: number; fallbackAhead: number; fallbackPast: number }
export const emptyClosure = (): ClosureCounts => ({ compared: 0, agree: 0, briefClosesEngineOpen: 0, briefClosesEngineAsks: 0, briefAsksEngineOpen: 0, engineClosesBriefNot: 0, engineAsksBriefOpen: 0, referenceUnmatched: 0 });
export const emptyDeadline = (): DeadlineCounts => ({ engineHasDeadline: 0, fallbackAhead: 0, fallbackPast: 0 });
const KEY: Record<Exclude<ClosureComparison, "agree">, keyof ClosureCounts> = { brief_closes_engine_open: "briefClosesEngineOpen", brief_closes_engine_asks: "briefClosesEngineAsks", brief_asks_engine_open: "briefAsksEngineOpen", engine_closes_brief_not: "engineClosesBriefNot", engine_asks_brief_open: "engineAsksBriefOpen" };

/**
 * One reading against the engine. Closure is compared only when either side signals a settlement (both "open" says
 * nothing). The deadline fallback is counted when the reading has a date and the engine has no confirmed one.
 */
export function measureReading(sys: Sys, eventId: string, reading: { settles_earlier?: unknown; has_reference?: unknown; deadline?: unknown }, now: number, closure: ClosureCounts, deadline: DeadlineCounts): void {
  const sitId = sys.correlator.situationOf(eventId);
  if (!sitId || !sys.store.has(sitId)) return;
  const sit = sys.store.get(sitId);
  const shared = sharedReferenceWithEarlier(sys, eventId);
  const engine = engineClosureOf(explainAttention(sys, sit).reason), brief = briefClosureOf(String(reading.settles_earlier), shared);
  if (engine !== "open" || brief !== "open") {
    closure.compared++;
    const c = compareClosure(engine, brief);
    if (c === "agree") closure.agree++; else closure[KEY[c]]++;
    if (reading.settles_earlier === "yes" && reading.has_reference === true && !shared) closure.referenceUnmatched++;
  }
  const day = typeof reading.deadline === "string" && /^\d{4}-\d{2}-\d{2}$/.test(reading.deadline) ? reading.deadline : null;
  if (!day) return;
  if (confirmedDeadline(sys, sit, true) !== null) deadline.engineHasDeadline++;
  else if (Date.parse(`${day}T23:59:59Z`) > now) deadline.fallbackAhead++; else deadline.fallbackPast++;
}
