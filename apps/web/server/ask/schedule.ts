/**
 * Ask Xaviour — scheduling requests ("schedule a meeting with Amara tomorrow
 * at 10"). Deterministic, no model: a bounded grammar turns the sentence into
 * the typed CREATE_CALENDAR_EVENT params, the engine records the PROPOSAL, and
 * the user's tap on the card is the confirmation that lets the engine insert
 * the event. Nothing here touches Google.
 *
 * Time zone: the wall-clock time the user typed is interpreted in
 * XAVIOUR_TIMEZONE (default Europe/Dublin — the early-access base) and sent to
 * Google as a UTC instant. Server clocks (ECS runs UTC) never leak into it.
 */

export interface ScheduleRequest {
  summary: string;
  /** UTC ISO instants — the shape the action schema requires. */
  start: string;
  end: string;
  attendees: string[];
  /** Human copy for the card: "Thursday 3 September, 10:00–10:30". */
  whenLabel: string;
  /** A name the user mentioned that resolved to nobody — ask for the address. */
  unresolvedName?: string;
}

export type ScheduleParse =
  | { ok: true; request: ScheduleRequest }
  | { ok: false; reason: "no_time" | "no_day" | "past" };

import { addDays, appTimezone, zonedDate as zonedDateOf, zonedToUtc as zonedToUtcIn } from "../time/appTimezone";
import { currentDateLocale, currentLanguage, tr } from "../i18n/context";

export { DEFAULT_TIMEZONE } from "../time/appTimezone";
const DEFAULT_MINUTES = 30;
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** The one application timezone (see server/time/appTimezone.ts). */
export function scheduleTimezone(): string {
  return appTimezone();
}

/** The UTC instant of a wall-clock time in `tz` (re-exported for the parser tests). */
export function zonedToUtc(y: number, m: number, d: number, h: number, min: number, tz: string): number {
  return zonedToUtcIn(y, m, d, h, min, tz);
}

function zonedDate(utcMs: number, tz: string): { y: number; m: number; d: number; weekday: number } {
  return zonedDateOf(utcMs, tz);
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const DURATION_RE = /\bfor\s+(?:(an?|\d+)\s*(hour|hours|hr|hrs|h)|(\d+)\s*(min|mins|minutes))\b/i;

/** Pull the wall-clock hour/minute out of the sentence; "at 10" → 10:00, "2pm" → 14:00. */
function parseTime(text: string): { h: number; min: number; span: string } | null {
  const lower = text.toLowerCase();
  if (/\bnoon\b|\bmidday\b/.test(lower)) return { h: 12, min: 0, span: "noon" };
  // Prefer an explicit "at HH[:MM]" over any bare number (which could be a day-of-month).
  const at = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\b/i.exec(text);
  const m = at ?? /\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/i.exec(text) ?? /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  const mer = (m[3] ?? "").replace(/\./g, "").toLowerCase();
  if (!Number.isInteger(h) || h > 23 || min > 59) return null;
  if (mer === "pm" && h < 12) h += 12;
  if (mer === "am" && h === 12) h = 0;
  // "at 2" with no meridiem in a working day means 14:00, never 02:00.
  if (!mer && h >= 1 && h <= 6) h += 12;
  return { h, min, span: m[0] };
}

/** Which calendar day the user means, in the schedule zone. `"invalid"` = a date was named but does not exist. */
function parseDay(text: string, today: { y: number; m: number; d: number; weekday: number }): { y: number; m: number; d: number } | "invalid" | null {
  const lower = text.toLowerCase();
  if (/\btomorrow\b/.test(lower)) return addDays(today, 1);
  if (/\btoday\b/.test(lower)) return today;
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(lower);
  if (iso) return { y: Number(iso[1]), m: Number(iso[2]), d: Number(iso[3]) };
  // Every "<day> <word>" / "<word> <day>" pair is tried, so a duration such as
  // "30 min" earlier in the sentence cannot shadow the real "14 September".
  const pairs = [
    ...[...lower.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]{3,})\b/g)].map((m) => ({ day: m[1]!, mon: m[2]! })),
    ...[...lower.matchAll(/\b([a-z]{3,})\s+(\d{1,2})(?:st|nd|rd|th)?\b/g)].map((m) => ({ day: m[2]!, mon: m[1]! })),
  ];
  for (const cand of pairs) {
    const mi = MONTHS.findIndex((mm) => mm.startsWith(cand.mon.slice(0, 3)));
    if (mi < 0) continue;
    const d = Number(cand.day);
    const y = mi + 1 < today.m || (mi + 1 === today.m && d < today.d) ? today.y + 1 : today.y;
    // "31 September" is not a date: refuse rather than let Date roll it into October.
    if (d < 1 || d > new Date(Date.UTC(y, mi + 1, 0)).getUTCDate()) return "invalid";
    return { y, m: mi + 1, d };
  }
  const wd = DAYS.findIndex((name) => new RegExp(`\\b(?:next\\s+|this\\s+|on\\s+)?${name.slice(0, 3)}(?:${name.slice(3)})?\\b`).test(lower));
  if (wd >= 0) {
    let delta = (wd - today.weekday + 7) % 7;
    if (delta === 0) delta = 7; // "Thursday" said on a Thursday means next week's
    return addDays(today, delta);
  }
  return null;
}

function parseDuration(text: string): number {
  const m = DURATION_RE.exec(text);
  if (!m) return DEFAULT_MINUTES;
  if (m[2]) return (m[1] === "a" || m[1] === "an" ? 1 : Number(m[1])) * 60;
  return Number(m[3]);
}

/** The event title: an explicit "about X" / quoted title wins; else "Meeting with <name>" / "Meeting". */
function parseTitle(text: string, names: string[]): string {
  const quoted = /["“]([^"”]{2,120})["”]/.exec(text);
  if (quoted) return quoted[1]!.trim();
  const about = /\b(?:about|regarding|re|titled|called|on the subject of)\s+(.{2,120}?)(?=\s+(?:tomorrow|today|on|at|next|this|for)\b|[.?!]|$)/i.exec(text);
  if (about) return about[1]!.trim().replace(/^["“]|["”]$/g, "");
  const kind = /\b(call|catch[- ]?up|sync|review|interview|demo|lunch|coffee|chat)\b/i.exec(text)?.[1];
  const t = tr().answers.schedule;
  const what = kind ? kind[0]!.toUpperCase() + kind.slice(1).toLowerCase() : t.meeting;
  return names.length ? t.titleWith(what, names) : what;
}

export interface ScheduleContext {
  /** UTC "now". */
  now: number;
  timeZone: string;
  /** Resolved attendees from the directory (people cards / senders), by display name. */
  people: { name: string; email: string }[];
  /** The account owner's address — never invited to their own event. */
  selfEmail: string;
  /** A capitalised name the router could not resolve (asks for the address rather than guessing). */
  unresolvedName?: string;
}

/**
 * Parse one scheduling sentence. Returns the typed params plus card copy, or the
 * reason a clarifying question is needed. Never invents a time or an attendee.
 */
export function parseScheduleRequest(text: string, ctx: ScheduleContext): ScheduleParse {
  const tz = ctx.timeZone;
  const today = zonedDate(ctx.now, tz);
  const time = parseTime(text);
  if (!time) return { ok: false, reason: "no_time" };
  const named = parseDay(text, today);
  if (named === "invalid") return { ok: false, reason: "no_day" };
  let day = named;
  if (!day) {
    // No day named: today if the time is still ahead of us, otherwise ask.
    const candidate = zonedToUtc(today.y, today.m, today.d, time.h, time.min, tz);
    if (candidate > ctx.now) day = today; else return { ok: false, reason: "no_day" };
  }
  const startMs = zonedToUtc(day.y, day.m, day.d, time.h, time.min, tz);
  if (startMs <= ctx.now) return { ok: false, reason: "past" };
  const endMs = startMs + parseDuration(text) * 60_000;

  const self = ctx.selfEmail.toLowerCase();
  const explicit = (text.match(EMAIL_RE) ?? []).map((e) => e.toLowerCase());
  const attendees = [...new Set([...ctx.people.map((p) => p.email.toLowerCase()), ...explicit])].filter((e) => e !== self);
  const names = ctx.people.map((p) => p.name).concat(explicit.filter((e) => !ctx.people.some((p) => p.email.toLowerCase() === e)));

  // English keeps its en-IE card format in every region; Spanish follows the request locale.
  const fmt = currentLanguage() === "en" ? "en-IE" : currentDateLocale();
  const parts = new Intl.DateTimeFormat(fmt, { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).formatToParts(new Date(startMs));
  const part = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hm = new Intl.DateTimeFormat(fmt, { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const whenLabel = tr().answers.schedule.whenLabel(part("weekday"), part("day"), part("month"), hm.format(new Date(startMs)), hm.format(new Date(endMs)));

  return {
    ok: true,
    request: {
      summary: parseTitle(text, names),
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      attendees,
      whenLabel,
      unresolvedName: ctx.unresolvedName,
    },
  };
}

/** Card copy for a proposed event — exactly what the confirmation will create. */
export function describeSchedule(req: ScheduleRequest): { detail: string; prose: string } {
  const t = tr().answers.schedule;
  const who = req.attendees.length === 0 ? t.noAttendees : t.invite(req.attendees.join(", "));
  return {
    detail: `${req.summary} · ${req.whenLabel} · ${who}`,
    prose: t.prose(req.summary, req.whenLabel, req.attendees.join(", ")),
  };
}
