/**
 * The closed Calendar adapter: the ONLY translation from CREATE_CALENDAR_EVENT
 * into a Google Calendar call. Same discipline as gmailAdapter.ts — a fixed,
 * hand-written call shape per action, no generic passthrough, and every
 * precondition checked BEFORE the mutation boundary opens.
 *
 * Attendees are the validated addresses from the typed proposal (zod email,
 * ≤50); the owner's own address is dropped (Google makes them the organiser
 * anyway) and duplicates collapse, so the invitation list is exactly what the
 * user reviewed. Google sends the invitations (sendUpdates=all) — Xaviour
 * never composes an invitation email itself.
 */
import { insertEvent } from "../google/calendar";
import type { GoogleAccountContext } from "../google/accountContext";
import { ResourceRejected, type AdapterResult } from "./gmailAdapter";
import type { ActionParams } from "./types";

/** Longest single event Xaviour will create (Phase 3A: meetings, not all-day blocks). */
const MAX_EVENT_MS = 24 * 60 * 60 * 1000;

/** Google event ids must be base32hex (0-9 a-v); a dash-less UUID already is. */
function eventIdFrom(proposalId: string): string {
  const id = proposalId.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-v]{5,1024}$/.test(id)) throw new Error("Proposal id cannot be used as a Calendar event id.");
  return id;
}

export async function performCalendarCreate(
  ctx: GoogleAccountContext,
  params: ActionParams<"CREATE_CALENDAR_EVENT">,
  opts: { selfEmail: string; eventKey: string; onMutationStart?: () => void },
): Promise<AdapterResult> {
  ctx.requireCapability("calendarEvents");

  const start = Date.parse(params.start);
  const end = Date.parse(params.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new ResourceRejected("INVALID_RESOURCE", "Event start or end is not a valid date-time.");
  }
  if (end <= start) throw new ResourceRejected("INVALID_RESOURCE", "Event must end after it starts.");
  if (end - start > MAX_EVENT_MS) throw new ResourceRejected("INVALID_RESOURCE", "Event is longer than a day.");

  const self = opts.selfEmail.toLowerCase();
  const attendees = [...new Set(params.attendees.map((a) => a.toLowerCase()))].filter((a) => a !== self);

  opts.onMutationStart?.(); // the insert is the mutation; anything after this is "outcome unknown"
  const created = await insertEvent(ctx, {
    id: eventIdFrom(opts.eventKey),
    summary: params.summary,
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    attendees,
  });
  return {
    executedIds: [created.id],
    skipped: [],
    // Attendee COUNT only — addresses are PII and stay out of the ledger.
    googleRef: { eventId: created.id, htmlLink: created.htmlLink, attendeeCount: attendees.length, invitationsSent: created.invitationsSent, alreadyExisted: created.alreadyExisted },
    inverse: null, // CANCEL_CALENDAR_EVENT is not executable yet — no honest inverse to record
  };
}
