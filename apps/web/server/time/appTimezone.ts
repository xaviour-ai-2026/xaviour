/**
 * The ONE application timezone. Production containers run in UTC, but every
 * user-facing "today" — the briefing date, the calendar day panel, the day
 * window read from Google Calendar, the scheduling parser, and the snapshot's
 * date boundary — must follow the user's day, not the server's.
 *
 * Early Access is single-timezone by configuration: XAVIOUR_TIMEZONE
 * (default Europe/Dublin). Per-user timezones are a later concern; when they
 * arrive, they replace `appTimezone()` and nothing else has to change.
 */

export const DEFAULT_TIMEZONE = "Europe/Dublin";

export function appTimezone(): string {
  return process.env.XAVIOUR_TIMEZONE || DEFAULT_TIMEZONE;
}

/** Offset (minutes east of UTC) that `tz` applies at the given UTC instant. */
function offsetAt(utcMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - utcMs) / 60_000);
}

/** The UTC instant of a wall-clock time in `tz` (DST-safe: two-pass offset correction). */
export function zonedToUtc(y: number, m: number, d: number, h: number, min: number, tz = appTimezone()): number {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const first = guess - offsetAt(guess, tz) * 60_000;
  return first - (offsetAt(first, tz) - offsetAt(guess, tz)) * 60_000;
}

export interface ZonedDate { y: number; m: number; d: number; weekday: number }
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Calendar date of a UTC instant as seen in `tz`. */
export function zonedDate(utcMs = Date.now(), tz = appTimezone()): ZonedDate {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "numeric", day: "numeric", weekday: "short" }).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const wd = parts.find((p) => p.type === "weekday")?.value.toLowerCase().slice(0, 3) ?? "sun";
  return { y: get("year"), m: get("month"), d: get("day"), weekday: Math.max(0, DAYS.indexOf(wd)) };
}

export function addDays(date: ZonedDate | { y: number; m: number; d: number }, n: number): { y: number; m: number; d: number } {
  const x = new Date(Date.UTC(date.y, date.m - 1, date.d + n));
  return { y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate() };
}

/** "2026-09-02" for the app-timezone date of `now` — the snapshot's day boundary key. */
export function dateKey(now = Date.now(), tz = appTimezone()): string {
  const z = zonedDate(now, tz);
  return `${z.y}-${String(z.m).padStart(2, "0")}-${String(z.d).padStart(2, "0")}`;
}

/** [start, end) UTC instants of one whole app-timezone day, `dayOffset` days from today. */
export function dayWindow(dayOffset = 0, now = Date.now(), tz = appTimezone()): { startMs: number; endMs: number } {
  const day = addDays(zonedDate(now, tz), dayOffset);
  const next = addDays(day, 1);
  return { startMs: zonedToUtc(day.y, day.m, day.d, 0, 0, tz), endMs: zonedToUtc(next.y, next.m, next.d, 0, 0, tz) };
}

/** "Wednesday 2 September" in the app timezone ("Miércoles, 2 de septiembre" in Spanish). */
export function dayLabel(now = Date.now(), tz = appTimezone(), language: "en" | "es" = "en"): string {
  if (language === "es") {
    const es = new Intl.DateTimeFormat("es-ES", { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).format(new Date(now));
    return es.charAt(0).toUpperCase() + es.slice(1);
  }
  const parts = new Intl.DateTimeFormat("en-IE", { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).formatToParts(new Date(now));
  const part = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${part("weekday")}, ${part("day")} ${part("month")}`;
}

/** "10:00" in the app timezone. */
export function timeLabel(instant: number | string | Date, tz = appTimezone()): string {
  return new Intl.DateTimeFormat("en-IE", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(instant));
}
