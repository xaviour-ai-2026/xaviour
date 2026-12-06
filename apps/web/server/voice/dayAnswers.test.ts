/**
 * Everyday voice questions are answered from the snapshot, never with a generic refusal. Pure.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Snapshot } from "../pipeline/store";
import type { CalendarEvent } from "../google/calendar";
import { classifyDayQuestion, answerDayQuestion } from "./dayAnswers";

test("classifies the everyday questions, and only those", () => {
  const cases: [string, ReturnType<typeof classifyDayQuestion>][] = [
    ["What matters tomorrow.", "tomorrow"], ["what matters tomorrow?", "tomorrow"], ["How does tomorrow look", "tomorrow"],
    ["What matters today?", "today"], ["what matters", "today"], ["what needs my attention", "today"],
    ["What am I waiting on?", "waiting"], ["who owes me a reply", "waiting"],
    ["What needs my decision?", "decisions"], ["any decisions for me", "decisions"],
    ["What changed?", "changed"], ["anything new", "changed"],
    ["Summarize my day", "summary"], ["catch me up", "summary"],
    ["What can I ignore?", "ignore"], ["what's safe to tidy", "ignore"],
    ["What did Laura say about the deck?", null], ["draft a reply to Rea", null], ["tell me about Nordwind", null],
  ];
  for (const [q, expected] of cases) assert.equal(classifyDayQuestion(q), expected, q);
});

const snapshot = {
  connected: true,
  user: { firstName: "C", fullName: "C E" },
  summary: { dayLabel: "Thursday", messagesUnderstood: 412, handledQuietly: 27, agentStatus: "Up to date" },
  decisions: [
    { decisionId: "d-1", state: "pending", person: { personId: "p1", name: "Rea Halden", role: "", initials: "RH" }, urgency: "high", kicker: "closes tomorrow", headline: "Cedar Dental closes tomorrow", narrative: "", workSteps: [], recommendedAction: { title: "", buttonLabel: "", outcome: "" }, alternatives: [], nextUp: "", confidence: "high", reasons: [], evidenceExcerpt: "", sourceRef: { providerMessageId: "m1", providerConversationId: "c1", sender: "a@b", receivedAt: "2026-09-25T08:00:00.000Z" }, chip: { tone: "now", label: "closes tomorrow" } },
    { decisionId: "d-2", state: "pending", person: { personId: "p2", name: "Nordwind", role: "", initials: "N" }, urgency: "low", kicker: "refund", headline: "Refund of €214", narrative: "", workSteps: [], recommendedAction: { title: "", buttonLabel: "", outcome: "" }, alternatives: [], nextUp: "", confidence: "high", reasons: [], evidenceExcerpt: "", sourceRef: { providerMessageId: "m2", providerConversationId: "c2", sender: "a@b", receivedAt: "2026-09-25T08:00:00.000Z" }, chip: { tone: "calm", label: "when you like" } },
    { decisionId: "d-3", state: "decided", person: { personId: "p3", name: "Done", role: "", initials: "D" }, urgency: "low", kicker: "", headline: "Already decided", narrative: "", workSteps: [], recommendedAction: { title: "", buttonLabel: "", outcome: "" }, alternatives: [], nextUp: "", confidence: "high", reasons: [], evidenceExcerpt: "", sourceRef: { providerMessageId: "m3", providerConversationId: "c3", sender: "a@b", receivedAt: "2026-09-25T08:00:00.000Z" } },
  ],
  waiting: [
    { waitingId: "w-1", direction: "owed_to_you", state: "watching", aging: "overdue", counterpart: { personId: "p4", name: "Jonas Weber", role: "", initials: "JW" }, subject: "Kestrel contract", narrative: "", waitingSince: "2026-09-22T08:00:00.000Z", nextStep: { at: "2026-09-26T08:00:00.000Z", description: "" }, draftedNudge: "", sourceRef: { providerMessageId: "m4", providerConversationId: "c4", sender: "a@b", receivedAt: "2026-09-22T08:00:00.000Z" } },
    { waitingId: "w-2", direction: "you_owe", state: "watching", aging: "calm", counterpart: { personId: "p5", name: "Laura", role: "", initials: "L" }, subject: "Deck", narrative: "", waitingSince: "2026-09-24T08:00:00.000Z", nextStep: { at: "2026-09-26T08:00:00.000Z", description: "" }, draftedNudge: "", sourceRef: { providerMessageId: "m5", providerConversationId: "c5", sender: "a@b", receivedAt: "2026-09-24T08:00:00.000Z" } },
  ],
  review: [{}, {}, {}],
  people: [], activity: [],
  tidy: { itemsUnderstood: 2000, safeToTidy: 184, items: [], categories: [{ key: "promotions", label: "Promotions", count: 120 }, { key: "newsletters", label: "Newsletters", count: 64 }], recurring: [], protectedGroups: [], continuousTidy: false },
  signals: [{ signalId: "s-1", kind: "flight", title: "Ryanair W5KHSG", typeLabel: "Flight", meta: "", alert: "new", icon: "✈️", createdAt: "2026-09-25T08:00:00.000Z", summary: "W5KHSG", expiry: { at: null, basis: "none" }, sourceRef: { providerMessageId: "m6", providerConversationId: "c6", sender: "a@b", receivedAt: "2026-09-25T08:00:00.000Z" }, carrier: "Ryanair", flightNumber: "FR1", route: "DUB-MAD", departsAt: "2026-09-26T07:00:00.000Z" }],
  calendar: { dayLabel: "Thursday", headline: "", summary: "", items: [{ itemId: "e1", kind: "meeting", timeLabel: "11:30", title: "Partner sync", narrative: "" }], whyNote: "" },
} as unknown as Snapshot;

const flat = (segs: { value: string }[]) => segs.map((s) => s.value).join(" ");

test("what matters tomorrow: calendar, decisions due, travel — never 'nothing needs you' with open decisions", () => {
  const tomorrow: CalendarEvent[] = [{ id: "e", title: "Flight to Madrid", start: "2026-09-26T07:00:00.000Z", end: "2026-09-26T09:00:00.000Z", allDay: false, location: "", attendeeCount: 0, description: "" }];
  const a = flat(answerDayQuestion("tomorrow", { snapshot, tomorrowEvents: tomorrow, tz: "Europe/Dublin" }));
  assert.match(a, /Tomorrow you have 1 event: 08:00 Flight to Madrid\./);
  assert.match(a, /Before then, 1 decision: Rea Halden — Cedar Dental closes tomorrow/);
  assert.match(a, /Travel and bookings: Ryanair W5KHSG/);
  assert.match(a, /1 reply still owed to you/);
  assert.doesNotMatch(a, /Nothing needs you/);
});

test("today / waiting / decisions / ignore / changed / summary are grounded in the snapshot", () => {
  assert.match(flat(answerDayQuestion("today", { snapshot })), /2 things need you: Rea Halden — Cedar Dental closes tomorrow \(closes tomorrow\) and Nordwind — Refund of €214/);
  assert.match(flat(answerDayQuestion("waiting", { snapshot })), /1 open loop: Jonas Weber on Kestrel contract \(overdue\)\. And 1 reply owed by you/);
  assert.match(flat(answerDayQuestion("decisions", { snapshot })), /2 decisions: Rea Halden — .* and Nordwind — Refund of €214 \(when you like\)\. Each one waits for your confirmation/);
  assert.match(flat(answerDayQuestion("ignore", { snapshot })), /184 messages can be tidied safely: 120 promotions and 64 newsletters\. Nothing moves until you approve it/);
  assert.match(flat(answerDayQuestion("changed", { snapshot })), /412 messages understood, 27 handled quietly/);
  assert.match(flat(answerDayQuestion("summary", { snapshot })), /2 decisions, 1 open loop, 3 review items\. Calendar: 11:30 Partner sync\. First up: Rea Halden/);
});

test("an empty day is said plainly, not as a refusal", () => {
  const empty = { ...snapshot, decisions: [], waiting: [], signals: [], review: [], calendar: { ...snapshot.calendar, items: [] }, tidy: { ...snapshot.tidy, safeToTidy: 0, categories: [] } } as unknown as Snapshot;
  assert.match(flat(answerDayQuestion("today", { snapshot: empty })), /Nothing needs you today/);
  assert.match(flat(answerDayQuestion("waiting", { snapshot: empty })), /not waiting on anyone/);
  assert.match(flat(answerDayQuestion("ignore", { snapshot: empty })), /Nothing is waiting to be tidied/);
});
