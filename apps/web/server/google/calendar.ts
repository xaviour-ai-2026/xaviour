/**
 * Google Calendar REST client — plain fetch, no SDK. Two calls exist:
 *  - events.list on the primary calendar (today's events for the Calendar panel);
 *  - events.insert on the primary calendar (Phase 3A) — reached ONLY through the
 *    action engine after an explicit confirmation record was consumed.
 * Nothing here patches, deletes, lists other calendars or queries free/busy.
 */
import type { GoogleAccountContext } from "./accountContext";
import { dayWindow } from "../time/appTimezone";

export interface CalendarEvent {
  id: string;
  title: string;
  /** ISO datetime, or date-only string for all-day events. */
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  attendeeCount: number;
  description: string;
  /** The video-call link Google attached (Meet, or a conference entry point), when there is one. Phase 6 day drawer. */
  link?: string;
}

/** A failed Calendar read with its HTTP status, so a refused token (401) can be told from an outage (reconnect.ts). The message is unchanged. */
export class CalendarApiError extends Error {
  readonly status: number;
  constructor(status: number) { super(`Calendar API failed (${status}).`); this.name = "CalendarApiError"; this.status = status; }
}

interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  description?: string;
  start?: { dateTime?: string; date?: string };
  hangoutLink?: string;
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
  end?: { dateTime?: string; date?: string };
  attendees?: unknown[];
}

/**
 * Confirmed events for ONE day, ordered by start time.
 *
 * `dayOffset` shifts the window in whole days from today (0 = today,
 * 1 = tomorrow). Parameterising the existing function keeps a single Calendar
 * read path rather than growing a near-identical `fetchTomorrowEvents`.
 */
/** An https video link from the event itself (never from its description). */
const meetingLink = (e: GoogleEvent): string | undefined => {
  const u = e.hangoutLink ?? e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri;
  return u && /^https:\/\//.test(u) ? u : undefined;
};

export async function fetchTodayEvents(
  ctx: GoogleAccountContext,
  dayOffset = 0,
): Promise<CalendarEvent[]> {
  ctx.requireCapability("calendarEvents"); // fails closed when Calendar wasn't granted
  const token = await ctx.accessToken();
  // The user's day, not the container's: production runs in UTC, and a
  // Dublin evening is already "tomorrow" there for an hour (see appTimezone).
  const { startMs, endMs } = dayWindow(dayOffset);

  const params = new URLSearchParams({
    timeMin: new Date(startMs).toISOString(),
    timeMax: new Date(endMs).toISOString(),
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "25",
  });
  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) { if (res.status === 401) ctx.tokenRefused?.(); throw new CalendarApiError(res.status); }
  const data = (await res.json()) as { items?: GoogleEvent[] };

  return (data.items ?? [])
    .filter((e) => e.status !== "cancelled")
    .map((e) => ({
      id: e.id,
      title: e.summary ?? "(untitled)",
      start: e.start?.dateTime ?? e.start?.date ?? "",
      end: e.end?.dateTime ?? e.end?.date ?? "",
      allDay: !e.start?.dateTime,
      location: e.location ?? "",
      attendeeCount: e.attendees?.length ?? 0,
      description: (e.description ?? "").slice(0, 200),
      ...(meetingLink(e) ? { link: meetingLink(e) } : {}),
    }));
}

const PRIMARY_EVENTS = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

export interface InsertEventInput {
  /**
   * Client-chosen event id (Google: base32hex, 5–1024 chars). The engine passes
   * the proposal id with its dashes stripped, so ONE proposal can only ever
   * produce ONE event at Google: a retry after an unknown outcome hits 409 and
   * is resolved by reading the event back instead of creating a second one.
   */
  id: string;
  summary: string;
  /** ISO-8601 UTC instants; Google renders them in the calendar's own zone. */
  start: string;
  end: string;
  attendees: string[];
}

export interface InsertedEvent {
  id: string;
  htmlLink: string;
  /** True when Google was asked to email the attendees (sendUpdates=all). */
  invitationsSent: boolean;
  /** True when the id already existed — a prior attempt had landed. */
  alreadyExisted: boolean;
}

/**
 * Create one event on the primary calendar. With attendees, `sendUpdates=all`
 * makes Google send the invitation emails — that is the attendee-invitation
 * behaviour, not something Xaviour composes itself. The caller (adapter) has
 * already validated the window and de-duplicated the attendee list.
 */
export async function insertEvent(ctx: GoogleAccountContext, input: InsertEventInput): Promise<InsertedEvent> {
  ctx.requireCapability("calendarEvents"); // calendar.events; fails closed otherwise
  const token = await ctx.accessToken();
  const hasAttendees = input.attendees.length > 0;
  const params = new URLSearchParams(hasAttendees ? { sendUpdates: "all" } : {});
  const body = {
    id: input.id,
    summary: input.summary,
    start: { dateTime: input.start },
    end: { dateTime: input.end },
    ...(hasAttendees ? { attendees: input.attendees.map((email) => ({ email })) } : {}),
  };
  const res = await fetch(`${PRIMARY_EVENTS}${hasAttendees ? `?${params}` : ""}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 409) {
    // Our id already exists: an earlier attempt reached Google. Read it back
    // rather than guessing — the outcome is then known, not duplicated.
    const existing = await fetch(`${PRIMARY_EVENTS}/${encodeURIComponent(input.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!existing.ok) throw new Error(`Calendar API failed (${existing.status}) reading an existing event.`);
    const data = (await existing.json()) as { id: string; htmlLink?: string };
    return { id: data.id, htmlLink: data.htmlLink ?? "", invitationsSent: hasAttendees, alreadyExisted: true };
  }
  if (!res.ok) throw new Error(`Calendar API failed (${res.status}).`);
  const data = (await res.json()) as { id: string; htmlLink?: string };
  return { id: data.id, htmlLink: data.htmlLink ?? "", invitationsSent: hasAttendees, alreadyExisted: false };
}
