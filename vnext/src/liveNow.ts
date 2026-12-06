/**
 * Live Now (client projection v1): transient, perishable state, shown only while it is useful right now.
 * Reuses the production lifecycle semantics (docs/contracts/live-now-lifecycle.md on main, commit 0f14ef0). Per item:
 *   expiresAt      the stated expiry of the thing itself (here: the end of a CONFIRMED deadline day), or null
 *   verifiedUntil  the verification lease: the source's own lease, renewed only by a successful source read. An item
 *                  that is no longer eligible loses it at once (omission revokes liveness)
 *   resolvedAt     the user's explicit resolution: idempotent, the first time is kept
 * An item is live only while unresolved, verified and unexpired. A client hides it at the earlier of verifiedUntil and
 * expiresAt (`until`). Live Now is an overlay: it never sets a Situation's level, section or owner, and the canvas status
 * does not read it, so its appearing, expiring or being resolved can never make the canvas CLEAR.
 * Eligible in v1 (Xaviour's state; never a model's word, never one reader's):
 *   deadline_soon   an open Situation (needs you / must know) with a CONFIRMED deadline ending within the next 24 hours
 *   send_in_flight  a send the user approved that is executing or being verified
 * Security holds, one-time codes and travel changes need a stated expiry that vNext's evidence does not read yet.
 * Deadline days are read as UTC days in v1.
 */
import { explainAttention } from "./attention.ts";
import { readerOf } from "./evidence.ts";
import { isAutomatedEvent } from "./trust.ts";
import type { Sys } from "./system.ts";
import type { Situation } from "./types.ts";
import { HOUR } from "./util.ts";

export type LiveKind = "deadline_soon" | "send_in_flight" | TimelyKind;
/**
 * Brief island (phase 4, pilot owner only, sys.island): time-bound things the Brief reading found in the mail. Each is
 * shown from a lead time before its moment and leaves by itself after it, so finished logistics never need dismissing.
 * Windows follow the approved prototype (v12): a code while it is valid, a parcel until its delivery day ends, a trip
 * from three days before, a table from two days before, an appointment or event from the day before.
 * Only a code the reading judged REQUESTED by the owner (tier timely_only) is an island item; an unexpected code or
 * login alert is a security matter instead (src/attention.ts, `unexpectedSecurity`). The code's value is never stored:
 * the island shows that a code is there, not what it is.
 */
export type TimelyKind = "code" | "parcel" | "travel" | "reservation" | "appointment";
const HOURS = (n: number) => n * HOUR;
const TIMELY: Record<string, { kind: TimelyKind; leadMs: number; afterMs: number }> = {
  sign_in_code: { kind: "code", leadMs: 0, afterMs: HOURS(0.25) },
  parcel: { kind: "parcel", leadMs: 0, afterMs: 0 },
  travel: { kind: "travel", leadMs: HOURS(72), afterMs: HOURS(6) },
  reservation: { kind: "reservation", leadMs: HOURS(48), afterMs: HOURS(3) },
  appointment: { kind: "appointment", leadMs: HOURS(24), afterMs: HOURS(2) },
  event: { kind: "appointment", leadMs: HOURS(24), afterMs: HOURS(2) },
};
/** A moment the reading gave: a day (taken as its start for the lead and its end for the expiry) or a day and time. */
const momentOf = (m: string | null): { start: number; end: number } | null => {
  if (!m) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(m)) { const s = Date.parse(`${m}T00:00:00Z`); return Number.isFinite(s) ? { start: s, end: endOfDay(m) } : null; }
  const t = Date.parse(`${m}:00Z`); return Number.isFinite(t) ? { start: t, end: t } : null;
};
/** The window of one reading, or null when it is not an island item. Pure, for tests. */
export function timelyWindow(b: { tier: string; timelyKind: string; timelyMoment: string | null }, receivedAt: string): { kind: TimelyKind; from: number; until: number } | null {
  const spec = TIMELY[b.timelyKind];
  if (!spec) return null;
  const received = Date.parse(receivedAt);
  if (b.timelyKind === "sign_in_code") return b.tier === "timely_only" && Number.isFinite(received) ? { kind: "code", from: received, until: received + spec.afterMs } : null;
  if (b.timelyKind === "parcel") { const m = momentOf(b.timelyMoment); return Number.isFinite(received) ? { kind: "parcel", from: received, until: m ? m.end : received + HOURS(72) } : null; }
  const m = momentOf(b.timelyMoment);
  return m ? { kind: spec.kind, from: m.start - spec.leadMs, until: m.end + spec.afterMs } : null;
}
const TIMELY_LABEL: Record<TimelyKind, string> = { code: "Sign-in code", parcel: "Parcel on its way", travel: "Trip coming up", reservation: "Booking coming up", appointment: "Appointment coming up" };
/**
 * Durable lifecycle metadata, one record per Live Now ITEM (keyed by Situation, kind and stated expiry, like a signal
 * id in production), so a resolution is kept for that item for good. No subject, summary or value is kept.
 */
export interface LiveLife { situationId: string; kind: LiveKind; expiresAt: string | null; verifiedUntil: string | null; resolvedAt: string | null }
/** What a client receives while the item is live. `until` = the earlier of expiresAt and verifiedUntil. */
export interface LiveNowView { kind: LiveKind; label: string; until: string; expiresAt: string | null; verifiedUntil: string }

const WINDOW_MS = 24 * HOUR;
const endOfDay = (isoDay: string): number => Date.parse(`${isoDay}T23:59:59.999Z`);

/**
 * The earliest CONFIRMED deadline of this Situation that has not passed; with `orPast`, the latest one that has, when
 * none is ahead (a card keeps showing what was due). Candidates and conflicts never count.
 */
export function confirmedDeadline(sys: Sys, sit: Situation, orPast = false): string | null {
  const now = sys.clock.nowMs();
  // Phase 3G: CONFIRMED, or the deterministic reader's date on trusted machine mail that the model did not contradict
  // (silence is not disagreement; a different model date already made it "unknown"/CONFLICTED).
  const TIMING = new Set(["deprecation", "action_required", "action_advised", "suspension_risk", "account_past_due", "payment_failure", "event_reminder", "booking_change"]);
  const trustedSingle = (f: { readings: { deterministic: string | null; model: string | null }; eventId: string; basis: string }) =>
    f.basis === "header" || (f.readings.deterministic !== null && (f.readings.model === null || f.readings.model === f.readings.deterministic) && isAutomatedEvent(sys.graph, sys.log.get(f.eventId))
      && (sys.items.get(f.eventId)?.items ?? []).some((i) => i.kind === "notice" && i.families.some((x) => TIMING.has(x))));
  const days = readerOf(sys).factsFor(sys, sit.id)
    .filter((f) => f.predicate === "deadline" && /^\d{4}-\d{2}-\d{2}$/.test(f.value) && (f.status === "CONFIRMED" || (f.status === "CANDIDATE" && trustedSingle(f)))).map((f) => f.value).sort();
  return days.find((d) => endOfDay(d) > now) ?? (orPast ? days.at(-1) ?? null : null);
}

/** The verification lease of every account this Situation's evidence came from: the earliest, or null if any is not live. */
function leaseOf(sys: Sys, sit: Situation): string | null {
  const accounts = [...new Set(sys.correlator.eventsOf(sit.id).filter((e) => e.source !== "user").map((e) => e.providerRef.accountId))];
  if (!accounts.length || !accounts.every((a) => sys.leases.isLive(a))) return null;
  return accounts.map((a) => sys.leases.get(a)!.verifiedUntil).sort()[0]!;
}

function eligible(sys: Sys, sit: Situation): { kind: LiveKind; expiresAt: string | null } | null {
  if (sit.state === "merged" || sit.state === "resolved") return null;
  if (sit.state === "acting" || sit.state === "verifying") return { kind: "send_in_flight", expiresAt: null };
  const level = explainAttention(sys, sit).level;
  if (level !== "needs_you" && level !== "must_know") return sys.island ? timelyOf(sys, sit) : null;
  const day = confirmedDeadline(sys, sit);
  if (!day || endOfDay(day) - sys.clock.nowMs() > WINDOW_MS) return sys.island ? timelyOf(sys, sit) : null;
  return { kind: "deadline_soon", expiresAt: new Date(endOfDay(day)).toISOString() };
}

/** The soonest-ending island item among this Situation's readings that is live now (pilot owner only). */
function timelyOf(sys: Sys, sit: Situation): { kind: LiveKind; expiresAt: string | null } | null {
  const now = sys.clock.nowMs();
  const live = sys.correlator.eventsOf(sit.id).flatMap((e) => { const b = sys.brief?.get(e.id); const w = b ? timelyWindow(b, e.occurredAt) : null; return w && w.from <= now && now < w.until ? [w] : []; })
    .sort((a, b) => a.until - b.until)[0];
  return live ? { kind: live.kind, expiresAt: new Date(live.until).toISOString() } : null;
}

const itemKey = (situationId: string, kind: LiveKind, expiresAt: string | null) => `${situationId}|${kind}|${expiresAt ?? "-"}`;
const itemsOf = (sys: Sys, situationId: string) => [...sys.live.values()].filter((l) => l.situationId === situationId);

/**
 * Re-check every Situation of the session (the vNext counterpart of verifySignals): an eligible item takes the source's
 * current lease; every other item of that Situation is revoked. A resolved item stays resolved, whatever comes after.
 */
export function refreshLive(sys: Sys): void {
  for (const sit of sys.store.all(sys.session)) refreshOne(sys, sit);
}
/**
 * XAV-71 (release 104): the same refresh for ONE Situation. A journal replay applies a decision to one card; the full
 * refresh re-judged all ~800 cards twice per entry (6.5 s of a production rebuild). The rebuild's own projection
 * refreshes every card once at the end, so what the island shows is the same.
 */
export function refreshLiveFor(sys: Sys, situationId: string): void {
  if (sys.store.has(situationId)) refreshOne(sys, sys.store.get(situationId));
}
function refreshOne(sys: Sys, sit: Situation): void {
  const e = eligible(sys, sit);
  const key = e ? itemKey(sit.id, e.kind, e.expiresAt) : null;
  for (const [k, life] of sys.live) if (life.situationId === sit.id && k !== key) life.verifiedUntil = null;
  if (!e || !key) return;
  const prior = sys.live.get(key);
  sys.live.set(key, { situationId: sit.id, kind: e.kind, expiresAt: e.expiresAt, verifiedUntil: leaseOf(sys, sit), resolvedAt: prior?.resolvedAt ?? null });
}

const isLive = (life: LiveLife, now: number) => !life.resolvedAt && life.verifiedUntil !== null && Date.parse(life.verifiedUntil) > now
  && (life.expiresAt === null || Date.parse(life.expiresAt) > now);

/** The live view of one Situation, or null. Fails closed: no lease, no expiry check, no resolution check, no item. */
export function liveNowOf(sys: Sys, situationId: string): LiveNowView | null {
  const now = sys.clock.nowMs();
  const life = itemsOf(sys, situationId).find((l) => isLive(l, now));
  if (!life || !life.verifiedUntil) return null;
  const until = life.expiresAt !== null && life.expiresAt < life.verifiedUntil ? life.expiresAt : life.verifiedUntil;
  const label = life.kind in TIMELY_LABEL ? TIMELY_LABEL[life.kind as TimelyKind] : life.kind === "send_in_flight" ? "Sending · checking it arrived"
    : life.expiresAt && life.expiresAt.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? "Due today" : "Due tomorrow";
  return { kind: life.kind, label, until, expiresAt: life.expiresAt, verifiedUntil: life.verifiedUntil };
}

/** The lifecycle record of the item a Situation currently shows (or last showed), for tests and diagnostics. */
export function liveRecordOf(sys: Sys, situationId: string): LiveLife | undefined {
  const items = itemsOf(sys, situationId);
  return items.find((l) => l.verifiedUntil !== null) ?? items.find((l) => l.resolvedAt !== null);
}

/**
 * A resolution the user made earlier (durable state), put back before the first refresh: the same item (Situation,
 * kind, stated expiry) is never shown again after a restart. A new item (another expiry) is judged on its own.
 */
export function restoreResolution(sys: Sys, situationId: string, kind: LiveKind, expiresAt: string | null, resolvedAt: string): void {
  sys.live.set(itemKey(situationId, kind, expiresAt), { situationId, kind, expiresAt, verifiedUntil: null, resolvedAt });
}

/** The items of one Situation the user has resolved (what the durable state keeps). */
export function resolvedItemsOf(sys: Sys, situationId: string): LiveLife[] {
  return itemsOf(sys, situationId).filter((l) => l.resolvedAt !== null);
}

/** "Understood": idempotent. Resolves the item the Situation shows now; the first resolution time is kept. */
export function resolveLive(sys: Sys, situationId: string): boolean {
  const now = sys.clock.nowMs();
  const live = itemsOf(sys, situationId).filter((l) => isLive(l, now));
  if (!live.length) return false;
  for (const l of live) { l.resolvedAt ??= sys.clock.now(); l.verifiedUntil = null; }
  return true;
}
