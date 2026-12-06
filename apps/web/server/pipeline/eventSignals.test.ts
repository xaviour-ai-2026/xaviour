/**
 * Calendar → Live Now tests. buildEventSignals is pure (no I/O, no writes):
 * only real, non-all-day events that are imminent or running become signals.
 * Run: pnpm test:events
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CalendarEvent } from "../google/calendar";
import { buildEventSignals } from "./buildSnapshot";

const NOW = Date.parse("2026-08-18T12:00:00Z");
const at = (mins: number) => new Date(NOW + mins * 60e3).toISOString();
function ev(p: Partial<CalendarEvent> & { id: string; start: string; end: string }): CalendarEvent {
  return { title: p.title ?? "Standup", location: p.location ?? "", attendeeCount: p.attendeeCount ?? 1, description: p.description ?? "", allDay: p.allDay ?? false, ...p };
}

test("an event starting within 2h becomes a live signal; one further out does not", () => {
  const soon = buildEventSignals([ev({ id: "a", start: at(45), end: at(75) })], NOW);
  assert.equal(soon.length, 1);
  assert.equal(soon[0]!.kind, "event");
  assert.equal(soon[0]!.typeLabel, "Calendar · in 45 min");
  assert.equal(buildEventSignals([ev({ id: "b", start: at(180), end: at(210) })], NOW).length, 0);
});

test("a running event stays live and reads as happening now; a finished one drops", () => {
  const running = buildEventSignals([ev({ id: "c", start: at(-10), end: at(20) })], NOW);
  assert.equal(running.length, 1);
  assert.equal(running[0]!.typeLabel, "Happening now");
  assert.equal(buildEventSignals([ev({ id: "d", start: at(-90), end: at(-30) })], NOW).length, 0);
});

test("all-day events are never 'live' — they belong to the Calendar panel", () => {
  assert.equal(buildEventSignals([ev({ id: "e", start: at(30), end: at(90), allDay: true })], NOW).length, 0);
});

test("the signal carries real facts (time, location, attendees) and the calendar event id", () => {
  const [s] = buildEventSignals([ev({ id: "cal-1", title: "Design review", start: at(30), end: at(60), location: "Room 2", attendeeCount: 4 })], NOW);
  assert.ok(s && s.kind === "event");
  assert.equal(s.title, "Design review");
  assert.equal(s.location, "Room 2");
  assert.match(s.meta, /Room 2/);
  assert.match(s.meta, /4 attendees/);
  assert.equal(s.sourceRef.providerMessageId, "cal-1");
  assert.equal(s.signalId, "s-cal-cal-1");
});

test("at most three calendar events reach the rail", () => {
  const many = Array.from({ length: 5 }, (_, i) => ev({ id: `m${i}`, start: at(10 + i), end: at(90) }));
  assert.equal(buildEventSignals(many, NOW).length, 3);
});

// ── buildWaiting × full index (E2E UAT fix 2026-08-20) ──
test("buildWaiting: a thread whose newest INDEX message is inbound never becomes 'they owe you', even when the working set missed that reply", async () => {
  const { buildWaiting } = await import("./buildSnapshot");
  const msg = (id: string, threadId: string, at: string, mine: boolean): import("../types").NormalizedMessage => ({ id, threadId, from: { name: mine ? "Me" : "Fin", email: mine ? "me@x.ie" : "fin@anthropic.com" }, to: [mine ? "fin@anthropic.com" : "me@x.ie"], subject: "Re: Support", snippet: "", bodyText: "hello there, quite a long body for the test", receivedAt: at, labelIds: ["INBOX"], hasListUnsubscribe: false, isFromNoReply: false, isSentByMe: mine });
  const old = new Date(Date.now() - 5 * 864e5).toISOString();
  const held = [msg("m1", "t1", old, false), msg("m2", "t1", new Date(Date.parse(old) + 60_000).toISOString(), true)]; // working set: my reply looks last
  // Full index knows a LATER inbound reply exists.
  const index = [
    { threadId: "t1", receivedAt: new Date(Date.parse(old) + 120_000).toISOString(), sentByMe: false },
    { threadId: "t1", receivedAt: old, sentByMe: false },
  ];
  assert.equal(buildWaiting(held, index).length, 0); // they came back — no false Waiting item
  assert.equal(buildWaiting(held).length, 1); // without the index the old (buggy-prone) view still watches — the call site now always passes the index
});
