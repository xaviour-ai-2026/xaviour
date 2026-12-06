/**
 * LIVE NOW MODEL — pure, presentation-agnostic. One place decides what is
 * "live" (transient: OTP/security code, flight/check-in, imminent booking,
 * delivery window, imminent calendar event), how urgent each item is, in what
 * order they show and how many the compact rail may show. The desktop
 * left-edge rail and a future mobile "Live N" chip/sheet both consume this;
 * neither owns the rules. No I/O; safe to unit-test.
 */
import type { Signal } from "@xaviour/core/schemas";
// Relative import: liveModel.test.ts runs under plain node, which has no "@/" alias.
import { dict, type Dict } from "../../lib/i18n";

export type Urgency = "now" | "soon" | "calm";

export interface LiveSignal {
  signal: Signal;
  urgency: Urgency;
  /** Epoch ms when the item stops being live (OTP expiry, event end); undefined = server decides on the next sync. */
  expiresAt?: number;
}

/** The compact rail shows at most this many icons; the rest fold behind a "+N". */
export const RAIL_MAX = 4;

const H = 36e5;

/**
 * Is the item still "now"? Every signal now carries an authoritative expiry, so this reads one field:
 * a stated or policy time gates the item, and basis "none" means no time exists to judge by — those
 * stay live until the server stops emitting them. (2026-09-07: replaces the per-kind special cases.)
 */
export function isLive(s: Signal, now: number): boolean {
  return s.expiry.at === null ? true : Date.parse(s.expiry.at) > now;
}

/** Urgency from the item's own time facts — never from copy. */
export function urgencyOf(s: Signal, now: number): Urgency {
  switch (s.kind) {
    case "otp": return "now"; // a code is only ever useful right now
    // A departsAt in the past means the pipeline had no parsable time (it falls back to the mail's date) → treat as "soon", not "now".
    case "flight": { const dt = Date.parse(s.departsAt) - now; return dt < 0 ? "soon" : dt <= 24 * H ? "now" : dt <= 72 * H ? "soon" : "calm"; }
    case "event": { const dt = Date.parse(s.startsAt) - now; return dt <= H ? "now" : "soon"; }
    case "reservation": return "soon"; // emitted only while imminent (server TTL)
    case "delivery": return "soon";
    // An account-security event is urgent while it is fresh: acting late is the entire risk.
    case "security": return now - Date.parse(s.createdAt) <= 6 * H ? "now" : "soon";
    // A dated renewal/charge: pressing inside 3 days, otherwise calm; undated ones are calm reminders.
    case "renewal": { if (!s.dueAt) return "calm"; const dt = Date.parse(s.dueAt) - now; return dt <= 72 * H ? "soon" : "calm"; }
  }
}

/** The authoritative expiry, or undefined when the signal states none (never a computed stand-in). */
export function expiryOf(s: Signal): number | undefined {
  return s.expiry.at === null ? undefined : Date.parse(s.expiry.at);
}

const RANK: Record<Urgency, number> = { now: 0, soon: 1, calm: 2 };
/** Within one urgency level: the most perishable kinds first, so a code or a meeting is never folded behind mail. */
const KIND_RANK: Record<Signal["kind"], number> = { otp: 0, security: 1, event: 2, flight: 3, delivery: 4, reservation: 5, renewal: 6 };

/**
 * The live set: filtered, urgency-tagged, ordered (most urgent first, then the
 * server's newest-first order preserved). Deterministic for a given `now`.
 */
export function liveSet(signals: readonly Signal[], now: number): LiveSignal[] {
  return signals
    .filter((s) => isLive(s, now))
    .map((s) => ({ signal: s, urgency: urgencyOf(s, now), expiresAt: expiryOf(s) }))
    .sort((a, b) => RANK[a.urgency] - RANK[b.urgency] || KIND_RANK[a.signal.kind] - KIND_RANK[b.signal.kind]);
}

/** What the compact rail renders: the first RAIL_MAX (or all when expanded) + how many are folded. */
export function railView(live: readonly LiveSignal[], showAll: boolean): { visible: LiveSignal[]; overflow: number } {
  if (showAll || live.length <= RAIL_MAX) return { visible: [...live], overflow: 0 };
  return { visible: live.slice(0, RAIL_MAX), overflow: live.length - RAIL_MAX };
}

/** Human "expires in" for OTP/event; empty when not applicable. `t`/`fmt` default to English (en-IE). */
export function expiryLabel(expiresAt: number | undefined, now: number, t: Dict = dict("en"), fmt = "en-IE"): string {
  if (expiresAt === undefined) return "";
  const e = t.signals.expiry;
  const mins = Math.ceil((expiresAt - now) / 60e3);
  if (mins <= 0) return e.expired;
  if (mins < 60) return e.expiresIn(mins);
  return e.endsAt(new Date(expiresAt).toLocaleTimeString(fmt, { hour: "2-digit", minute: "2-digit" }));
}
