/**
 * Snapshot lifecycle helpers for the non-blocking first load (2026-09-22).
 *
 * Why this exists: `GET /api/data` used to await the whole Gmail sync when a
 * user's snapshot was missing or older than the TTL. A sync can take 20–60 s
 * (more under Gmail rate limiting); the ALB cuts the request at 60 s and the
 * browser was left on "Reading your mail…" forever. The request path must now
 * answer at once with whatever is honest: the last good snapshot, or a clearly
 * labelled "first sync in progress" placeholder that carries NO communication
 * data. The sync itself keeps running in the background (store.ts).
 *
 * Everything here is pure: no I/O, no per-user state. store.ts owns the state.
 */
import type { Snapshot } from "./store";
import type { TodaySummary } from "@xaviour/core/schemas";
import { dayLabel as appDayLabel } from "../time/appTimezone";
import { currentLanguage, tr } from "../i18n/context";

export type SyncPhase = NonNullable<TodaySummary["syncPhase"]>;

/** What store.ts knows about one user's sync between requests. */
export interface SyncStatus {
  /** A background sync is running right now. */
  inFlight: boolean;
  /** Reason of the last failed sync, cleared by the next success. Content-free (error class/message only). */
  lastError: string | null;
  /** Epoch ms of the last successful sync; 0 when never. */
  lastSuccessAt: number;
}

/** The phase the client should show for this snapshot, given the sync status. */
export function phaseFor(hasSnapshot: boolean, status: SyncStatus): SyncPhase {
  if (status.inFlight) return hasSnapshot ? "syncing" : "cold";
  if (status.lastError !== null) return "failed";
  return hasSnapshot ? "ready" : "cold";
}

/**
 * Stamp the phase onto a copy of the snapshot. Never mutates the stored
 * snapshot: mutations in store.ts rely on reference identity of the cached
 * object, and the phase is request-time information, not data.
 */
export function withSyncPhase(snapshot: Snapshot, phase: SyncPhase): Snapshot {
  if (snapshot.summary.syncPhase === phase) return snapshot;
  return { ...snapshot, summary: { ...snapshot.summary, syncPhase: phase } };
}

/**
 * The cold placeholder: a VALID snapshot with every list empty and the status
 * saying why. `connected: true` because the Google account IS linked — the
 * "not connected" state is a different thing and must not be confused with
 * "not read yet". Nothing in here is invented: counts are 0 because nothing
 * has been counted.
 */
export function coldSnapshot(status: SyncStatus): Snapshot {
  const failed = !status.inFlight && status.lastError !== null;
  const t = tr().snapshot.store;
  const note = failed ? t.cold.failed(status.lastError ?? "") : t.cold.reading;
  return {
    connected: true,
    user: { firstName: t.firstName, fullName: t.fullName, initials: "X" },
    summary: {
      dayLabel: appDayLabel(undefined, undefined, currentLanguage()),
      messagesUnderstood: 0,
      handledQuietly: 0,
      agentStatus: note,
      health: failed ? "issue" : "indexing",
      healthLabel: failed ? t.syncIssue : t.cold.firstSync,
      statusDetail: [note],
      syncPhase: failed ? "failed" : "cold",
    },
    decisions: [],
    waiting: [],
    review: [],
    corrections: [],
    people: [],
    activity: [],
    tidy: { itemsUnderstood: 0, safeToTidy: 0, items: [], categories: [], examples: [], recurring: [], protectedGroups: [], continuousTidy: false },
    signals: [],
    calendar: { dayLabel: "", headline: failed ? t.cold.calendarNotRead : t.cold.readingCalendar, summary: note, items: [], whyNote: "" },
  };
}
