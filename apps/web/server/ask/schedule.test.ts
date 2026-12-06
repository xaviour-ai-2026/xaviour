/**
 * Ask Xaviour scheduling grammar — deterministic parsing of "schedule a
 * meeting with X tomorrow at 10" into typed CREATE_CALENDAR_EVENT params.
 * No Google, no DB, no model. Run: pnpm test:schedule
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyIntent } from "./resolve";
import { describeSchedule, parseScheduleRequest, zonedToUtc, type ScheduleContext } from "./schedule";

// Tuesday 1 September 2026, 09:00 in Dublin (IST = UTC+1) → 08:00Z.
const NOW = Date.UTC(2026, 8, 1, 8, 0);
const TZ = "Europe/Dublin";
const AMARA = { name: "Amara Okafor", email: "amara@partner.example" };
const ctx = (over: Partial<ScheduleContext> = {}): ScheduleContext => ({ now: NOW, timeZone: TZ, people: [], selfEmail: "me@xaviour.ai", ...over });

function ok(text: string, c: ScheduleContext = ctx()) {
  const r = parseScheduleRequest(text, c);
  if (!r.ok) assert.fail(`${text} → ${r.reason}`);
  return r.request;
}

test("the schedule intent is recognised, and reschedule/cancel are deliberately not", () => {
  for (const q of ["Schedule a meeting with Amara tomorrow at 10", "Book a call with amara@partner.example Thursday at 2pm", "Set up a 30 min catch-up with Tom on Friday at 11", "Put a dentist appointment in my calendar tomorrow at 9"]) {
    assert.equal(classifyIntent(q, false).intent, "schedule", q);
  }
  for (const q of ["Reschedule the meeting with Amara", "Cancel the call with Tom", "When is the meeting with Amara?", "Draft a reply to Amara about the meeting"]) {
    assert.notEqual(classifyIntent(q, false).intent, "schedule", q);
  }
});

test("wall-clock times are interpreted in the schedule zone, DST-safe", () => {
  // Summer: Dublin is UTC+1.
  assert.equal(new Date(zonedToUtc(2026, 9, 2, 10, 0, TZ)).toISOString(), "2026-09-02T09:00:00.000Z");
  // Winter: Dublin is UTC+0.
  assert.equal(new Date(zonedToUtc(2026, 12, 2, 10, 0, TZ)).toISOString(), "2026-12-02T10:00:00.000Z");
  // Another zone entirely.
  assert.equal(new Date(zonedToUtc(2026, 9, 2, 10, 0, "America/New_York")).toISOString(), "2026-09-02T14:00:00.000Z");
});

test("tomorrow at 10 → a 30-minute event starting 10:00 local, attendee from the resolved person", () => {
  const r = ok("Schedule a meeting with Amara tomorrow at 10", ctx({ people: [AMARA] }));
  assert.equal(r.start, "2026-09-02T09:00:00.000Z");
  assert.equal(r.end, "2026-09-02T09:30:00.000Z");
  assert.deepEqual(r.attendees, [AMARA.email]);
  assert.equal(r.summary, "Meeting with Amara Okafor");
  assert.equal(r.whenLabel, "Wednesday 2 September, 10:00–10:30");
});

test("explicit emails, durations, meridiems, weekdays and dates are all understood", () => {
  const a = ok("Book a call with tom@marlowe.example on Thursday at 2pm for an hour");
  assert.equal(a.start, "2026-09-03T13:00:00.000Z");
  assert.equal(a.end, "2026-09-03T14:00:00.000Z");
  assert.deepEqual(a.attendees, ["tom@marlowe.example"]);
  assert.equal(a.summary, "Call with tom@marlowe.example");

  const b = ok("Set up a sync with Amara and priya@acme.example today at 15:30 for 45 minutes", ctx({ people: [AMARA] }));
  assert.equal(b.start, "2026-09-01T14:30:00.000Z");
  assert.equal(b.end, "2026-09-01T15:15:00.000Z");
  assert.deepEqual([...b.attendees].sort(), [AMARA.email, "priya@acme.example"]);

  const c = ok("Put a dentist appointment in my calendar on 14 September at 9:15");
  assert.equal(c.start, "2026-09-14T08:15:00.000Z");
  assert.deepEqual(c.attendees, []);

  const d = ok('Schedule "Board prep" tomorrow at noon');
  assert.equal(d.summary, "Board prep");
  assert.equal(d.start, "2026-09-02T11:00:00.000Z");
});

test("a duration earlier in the sentence cannot shadow the date, bare meridiems keep their half of the day, impossible dates ask", () => {
  const a = ok("Set up a 30 min sync on 14 September at 10");
  assert.equal(a.start, "2026-09-14T09:00:00.000Z");
  assert.equal(a.end, "2026-09-14T09:30:00.000Z");
  const b = ok("Book a call Thursday 8pm");
  assert.equal(b.start, "2026-09-03T19:00:00.000Z");
  const c = ok("Book a call Thursday 12am");
  assert.equal(c.start, "2026-09-02T23:00:00.000Z"); // 00:00 Dublin = 23:00Z the evening before
  assert.deepEqual(parseScheduleRequest("Schedule a call on 31 September at 10", ctx()), { ok: false, reason: "no_day" });
});

test("the account owner is never an attendee of their own event", () => {
  const r = ok("Schedule a meeting with me@xaviour.ai and amara@partner.example tomorrow at 10");
  assert.deepEqual(r.attendees, ["amara@partner.example"]);
});

test("nothing is invented: missing time, past time and an unresolved name each ask instead of guessing", () => {
  assert.deepEqual(parseScheduleRequest("Schedule a meeting with Amara tomorrow", ctx()), { ok: false, reason: "no_time" });
  assert.deepEqual(parseScheduleRequest("Schedule a meeting with Amara at 7am", ctx()), { ok: false, reason: "no_day" }); // 07:00 today already passed at 09:00
  assert.deepEqual(parseScheduleRequest("Schedule a meeting with Amara today at 7am", ctx()), { ok: false, reason: "past" });
  const r = ok("Schedule a meeting with Zoltan tomorrow at 10", ctx({ unresolvedName: "Zoltan" }));
  assert.equal(r.unresolvedName, "Zoltan");
  assert.deepEqual(r.attendees, []);
});

test("the card says exactly what confirming creates", () => {
  const r = ok("Schedule a meeting with Amara tomorrow at 10", ctx({ people: [AMARA] }));
  const d = describeSchedule(r);
  assert.equal(d.detail, "Meeting with Amara Okafor · Wednesday 2 September, 10:00–10:30 · invite amara@partner.example");
  assert.match(d.prose, /Nothing is in your calendar until you confirm\./);
});
