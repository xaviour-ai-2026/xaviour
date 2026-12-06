/**
 * Time-sensitive attention for bookings and appointments (2026-11-12; behind `reconcile`). Invented mail throughout.
 * What survived two independent reviews is deliberately small: while the day a plain booking confirmation or reminder
 * names is today or tomorrow, its card (already "worth knowing") shows that day. Nothing else changes, ever:
 *   B1  the label appears in the window and only there
 *   B2  THE INVARIANT: level, reason, section and offered actions are identical with the switch on and off, for every
 *       mail in this file (including every case the reviewers used to break the earlier versions), at every date
 *   B3  no label on an uncertain, implausible or missing date, on anything that is not a plain confirmation or
 *       reminder, on a card with a person's mail in it, or on other kinds of notice
 * Following a booking for later and filing it after its date were built and removed: the one date the readers keep can
 * be a cancel-by or reply-by day, and a subject cannot prove a notice is harmless.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { explainAttention } from "../src/attention.ts";
import { handle } from "../src/api/handler.ts";
import { projectSituation, type SituationProjection } from "../src/clientProjection.ts";
import { combineEvidence, readBodyDeterministic } from "../src/evidence.ts";
import { processPending } from "../src/orchestrator.ts";
import { prepare } from "../src/shadow/intake.ts";
import { cardDigest, journalEntryFor, rebuild, snapshotState, type DurableAction } from "../src/state/durable.ts";
import { createSystem, sync, type Sys } from "../src/system.ts";
import { ACC, SELF, SESSION } from "./fixture.ts";

type Mail = { from?: string; subject: string; at: string; body?: string; model?: string | null; thread?: string; category?: "notification" | "human" };
const TABLE = "no-reply@bookings.harbourkitchen.example", CLINIC = "reminders@northclinic.example", PERSON = "ana@harbourkitchen.example";
const DAY = 86_400_000;
const CONFIRMED: Mail = { subject: "Your reservation at Harbour Kitchen is confirmed", at: "2026-10-01T08:00:00.000Z", body: "Table for two. Your booking is scheduled for 20 October 2026.", model: "2026-10-20" };

function start(mail: Mail[], reconcile = true, now = "2026-10-01T09:00:00.000Z") {
  const sys = createSystem({ now, session: SESSION, selfIdentity: SELF, accounts: [{ accountId: ACC.gmail, source: "gmail" }], reconcile });
  sys.graph.add("Sam Rivera", "person", [SELF], "self", "seed");
  let n = 0;
  const add = (m: Mail): string => {
    const objectId = `bk-${n++}`, from = m.from ?? TABLE;
    sys.provider.put({ objectId, source: "gmail", accountId: ACC.gmail, containerId: m.thread ?? `th-${objectId}`, kind: "message", author: from, participants: [from, SELF], title: m.subject, body: m.body ?? "Automated message.", occurredAt: m.at });
    const e = sys.provider.toEvent(objectId);
    prepare(sys, e, m.category ?? "notification");
    const r = sys.log.ingest(e);
    assert.equal(r.status, "accepted");
    if (r.status !== "accepted") return objectId;
    if ((m.category ?? "notification") === "notification") sys.adjudications.set(r.event.id, "consequential");
    if (m.body) sys.evidence.set(r.event.id, combineEvidence(sys, r.event, readBodyDeterministic(m.body, { occurredAt: m.at }), { next_move: null, payment_status: null, action_required: null, initiated_by_user: null, deadline: m.model ?? null, authored_by_reader: null }, { readAt: m.at, attempt: 1 }));
    sync(sys); processPending(sys);
    return objectId;
  };
  return { sys, add, ids: mail.map(add) };
}
const sidOf = (sys: Sys, o: string) => sys.correlator.situationOf(sys.log.byObject(o)!.id)!;
const seen = (sys: Sys, o: string) => explainAttention(sys, sys.store.get(sidOf(sys, o)));
const cardOf = (sys: Sys, o: string): SituationProjection => projectSituation(sys, SESSION, sidOf(sys, o))!;
const on = (sys: Sys, day: string) => { sys.clock.advance(Date.parse(`${day}T09:00:00.000Z`) - sys.clock.nowMs()); sys.leases.renew(ACC.gmail, "gmail"); };


const DAYS = ["2026-10-01", "2026-10-09", "2026-10-11", "2026-10-19", "2026-10-20", "2026-10-22", "2026-11-20"];
const dated = (subject: string, extra: Partial<Mail> = {}): Mail => ({ subject, at: "2026-10-01T08:00:00.000Z", body: "Your booking is scheduled for 20 October 2026.", model: "2026-10-20", ...extra });
const REMINDER: Mail = { from: CLINIC, subject: "Appointment reminder", at: "2026-10-01T08:00:00.000Z", body: "Your appointment is scheduled for 20 October 2026.", thread: "th-c" };

test("B1 in the reminder window the card names its day; before and after it reads as it always did", () => {
  for (const mail of [CONFIRMED, REMINDER]) {
    const { sys, ids } = start([mail]);
    const read = (day: string) => { on(sys, day); const c = cardOf(sys, ids[0]!); return [c.attentionLevel, c.reasonCode, c.section, /It names 20 Oct\./.test(c.reason)]; };
    assert.deepEqual(read("2026-10-01"), ["MUST_KNOW", "NOTICE_KNOW", "Today", false], "19 days ahead: no label");
    assert.deepEqual(read("2026-10-18"), ["MUST_KNOW", "NOTICE_KNOW", "Today", false], "two days ahead at 09:00: not yet");
    assert.deepEqual(read("2026-10-19"), ["MUST_KNOW", "NOTICE_KNOW", "Today", true], "the day before");
    assert.equal(cardOf(sys, ids[0]!).dueAt, "2026-10-20");
    assert.deepEqual(read("2026-10-20"), ["MUST_KNOW", "NOTICE_KNOW", "Today", true], "the day");
    sys.clock.advance(Date.parse("2026-10-21T08:00:00.000Z") - sys.clock.nowMs());
    assert.match(cardOf(sys, ids[0]!).reason, /It names 20 Oct/, "still the evening of the 20th in the Americas");
    assert.deepEqual(read("2026-10-22"), ["MUST_KNOW", "NOTICE_KNOW", "Today", false], "afterwards: nothing is filed, nothing is claimed");
  }
  const off = start([CONFIRMED], false); on(off.sys, "2026-10-19");
  assert.doesNotMatch(cardOf(off.sys, "bk-0").reason, /It names/, "switch off: no label");
});

/** Every sequence the reviewers used, and the ordinary ones: the rule may never move a card. */
const EVERYTHING: [string, Mail[]][] = [
  ["confirmation", [CONFIRMED]], ["reminder", [REMINDER]],
  ...["Your booking request was declined", "We could not confirm your reservation", "Problem with your booking", "Your reservation is on the waiting list", "Your appointment: no-show fee charged", "Your booking will be released",
    "Balance outstanding on your booking", "Your booking is at risk", "You missed your appointment", "Your booking", "Update about your reservation", "Your booking isn't confirmed", "Your reservation cannot be confirmed",
    "Your booking is yet to be confirmed", "Your booking will only be confirmed once we receive your card details", "Booking confirmed - overbooked, alternative table offered", "Your booking is confirmed, subject to availability",
    "Booking confirmation withdrawn", "Your appointment is confirmed: bring ID or you will be turned away", "Reminder: reply to keep your reservation", "Reminder: your booking lapses tomorrow",
    "Reminder: your reservation will be given away", "Reminder: documents needed for your appointment", "Appointment reminder - second notice", "Reminder: your reservation deadline", "Reminder: your appointment was skipped",
    "Your reservation at Harbour Kitchen has been cancelled", "Your appointment has been rescheduled", "Payment failed for your booking at Harbour Kitchen", "Deposit payment received for your booking",
    "Security alert about your reservation account", "New sign-in to your booking account", "Unauthorized access to your reservation account", "Budget alert for your appointment system", "Your Cloudbox storage report is ready",
  ].map((s): [string, Mail[]] => [s, [dated(s)]]),
  ["body says act", [dated(CONFIRMED.subject, { body: "Action required: confirm your attendance. Your booking is scheduled for 20 October 2026." })]],
  ["two dates, cancel-by first", [dated(CONFIRMED.subject, { body: "Cancel free of charge before 10 October 2026. Your booking is scheduled for 20 October 2026.", model: null })]],
  ["reminder with a reply-by date", [{ ...REMINDER, body: "Reply before 3 October 2026 to keep your slot." }]],
  ["reminder, return-the-form date first", [{ ...REMINDER, body: "Return the form before 10 October 2026. Your appointment is scheduled for 20 October 2026." }]],
  ["a person replies in the thread", [REMINDER, { from: PERSON, category: "human", subject: "Re: Appointment reminder", at: "2026-10-21T08:00:00.000Z", body: "You left a coat here.", thread: "th-c" }]],
  ["later routine mail in the card", [REMINDER, { from: CLINIC, subject: "Your visit summary and fee notice", at: "2026-10-20T22:00:00.000Z", thread: "th-c" }]],
  ["an undated second reminder", [REMINDER, { ...REMINDER, at: "2026-10-04T08:00:00.000Z", body: "See you soon." }]],
  ["event reminder after a booking mail", [dated("Your request has been approved: workshop booking", { body: "Cancel before 10 October 2026.", model: null, thread: "th-w" }), { subject: "Harbour workshop is starting soon", at: "2026-10-19T08:00:00.000Z", thread: "th-w" }]],
  ["ten years ahead", [dated(CONFIRMED.subject, { body: "Your booking is scheduled for 20 October 2036.", model: "2036-10-20" })]],
  ["old booking found late", [{ ...REMINDER, at: "2026-09-01T08:00:00.000Z", body: "Your appointment is scheduled for 5 September 2026." }]],
];

test("B2 the invariant: with the switch on, no card's level, reason, section or actions ever differ from the switch off", () => {
  for (const [name, mail] of EVERYTHING) for (const day of DAYS) {
    const a = start(mail, true, `${day}T09:00:00.000Z`), b = start(mail, false, `${day}T09:00:00.000Z`);
    for (const id of a.ids) {
      const x = cardOf(a.sys, id), y = cardOf(b.sys, id);
      assert.deepEqual([x.attentionLevel, x.reasonCode, x.section, x.candidateSection, x.primaryAction?.action, x.secondaryActions.map((s) => s.action), x.liveNow], [y.attentionLevel, y.reasonCode, y.section, y.candidateSection, y.primaryAction?.action, y.secondaryActions.map((s) => s.action), y.liveNow], `${name} on ${day}`);
    }
  }
});

test("B3 the label needs a plain confirmation or reminder and a date that is trusted and plausible", () => {
  const labelled = (mail: Mail[], day = "2026-10-19") => { const { sys, ids } = start(mail, true, `${day}T09:00:00.000Z`); const c = cardOf(sys, ids[0]!); return /It names 20 Oct/.test(c.reason) ? c.dueAt : null; };
  assert.equal(labelled([CONFIRMED]), "2026-10-20");
  assert.equal(labelled([{ ...REMINDER }]), "2026-10-20", "the deterministic reader alone, on automated mail");
  const no: [string, Mail[], string?][] = [
    ["only the model names a date", [dated(CONFIRMED.subject, { body: "See you soon." })]],
    ["the readers disagree", [dated(CONFIRMED.subject, { model: "2026-10-19" })]],
    ["no date", [dated(CONFIRMED.subject, { body: "Thank you.", model: null })]],
    ["ten years ahead", [dated(CONFIRMED.subject, { body: "Your booking is scheduled for 20 October 2036.", model: "2036-10-20" })], "2036-10-19"],
    ["a person's mail in the card", [REMINDER, { from: PERSON, category: "human", subject: "Re: Appointment reminder", at: "2026-10-02T08:00:00.000Z", body: "See you then.", thread: "th-c" }]],
    ["an undated second reminder", [REMINDER, { ...REMINDER, at: "2026-10-04T08:00:00.000Z", body: "See you soon." }]],
    ...["Your booking request was declined", "Your booking isn't confirmed", "Your booking is confirmed, subject to availability", "Reminder: reply to keep your reservation", "Appointment reminder - second notice", "Your Cloudbox storage report is ready",
      "Your reservation at Harbour Kitchen has been cancelled", "Payment failed for your booking at Harbour Kitchen", "Security alert about your reservation account"].map((s): [string, Mail[]] => [s, [dated(s)]]),
  ];
  for (const [name, mail, day] of no) { const a = start(mail, true, `${day ?? "2026-10-19"}T09:00:00.000Z`), b = start(mail, false, `${day ?? "2026-10-19"}T09:00:00.000Z`); assert.equal(cardOf(a.sys, a.ids[0]!).dueAt, cardOf(b.sys, b.ids[0]!).dueAt, name); assert.doesNotMatch(cardOf(a.sys, a.ids[0]!).reason, /It names/, name); }
});

test("B4 'Wrong time' is a reason the user can give; it is journaled and replays", () => {
  const { sys } = start([CONFIRMED]);
  const state = snapshotState(sys, [{ accountId: ACC.gmail, email: SELF }]).state;
  const r = rebuild(state, { now: "2026-10-19T09:00:00.000Z", reconcile: true });
  const sid = r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!, card = projectSituation(r.sys, SESSION, sid)!, digest = cardDigest(r.sys, sid);
  assert.ok(card.correctionOptions.some((o) => o.correction === "xaviour_got_this_wrong" && o.aspects?.some((x) => x.aspect === "timing" && x.label === "Wrong time")));
  const body = { correction: "xaviour_got_this_wrong", aspect: "timing" };
  assert.equal(handle(r.sys, SESSION, "POST", `/api/vnext/situations/${sid}/correction`, { ...body, version: card.version }).status, 200);
  const entry: DurableAction = { id: randomUUID(), seq: 9_001, ...journalEntryFor(r.sys, r.ids, r.maxSeq, sid, "correction", body, card.version, digest)! };
  assert.equal(entry.params.aspect, "timing");
  // Replayed outside the window too: the label is not part of what the user's tap is checked against.
  for (const now of ["2026-10-19T12:00:00.000Z", "2026-10-25T09:00:00.000Z"]) { const again = rebuild({ ...state, actions: [entry] }, { now, reconcile: true }); assert.deepEqual([again.report.applied, again.report.skipped], [1, []], now); }
});

test("M1 the feedback baseline counts what the journal holds: right, wrong, reasons, repeats, timing, consequential, and a fixed quiet sample", async () => {
  const { feedbackReport } = await import("../src/state/feedbackReport.ts");
  const { sys } = start([CONFIRMED,
    { subject: "Payment failed for your Harbour Kitchen membership", at: "2026-10-01T08:10:00.000Z" },
    { from: "news@shop.example", subject: "Weekly deals for you", at: "2026-10-01T08:20:00.000Z" },
    { from: "news@shop.example", subject: "Autumn sale preview for members", at: "2026-10-01T08:30:00.000Z" }]);
  for (const o of ["bk-2", "bk-3"]) sys.adjudications.set(sys.log.byObject(o)!.id, "low_value");
  const state = snapshotState(sys, [{ accountId: ACC.gmail, email: SELF }]).state;
  const NOW = "2026-10-05T09:00:00.000Z";
  const journal: DurableAction[] = [];
  const tap = (n: number, verb: "decision" | "correction", body: Record<string, unknown>) => {
    const r = rebuild({ ...state, actions: journal }, { now: NOW, reconcile: true });
    const sid = r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[n]!.id)!)!, card = projectSituation(r.sys, SESSION, sid)!, digest = cardDigest(r.sys, sid);
    assert.equal(handle(r.sys, SESSION, "POST", `/api/vnext/situations/${sid}/${verb}`, { ...body, version: card.version }).status, 200, JSON.stringify(body));
    journal.push({ id: randomUUID(), seq: 9_000 + journal.length, ...journalEntryFor(r.sys, r.ids, r.maxSeq, sid, verb, body, card.version, digest)! });
  };
  tap(1, "correction", { correction: "xaviour_got_this_right" });
  tap(0, "correction", { correction: "xaviour_got_this_wrong", aspect: "timing" });
  tap(2, "correction", { correction: "xaviour_got_this_wrong" });
  tap(3, "correction", { correction: "xaviour_got_this_wrong", aspect: "importance" });
  tap(1, "decision", { action: "acknowledge" });
  tap(1, "correction", { correction: "this_is_mine" }); // a failed payment the user had to bring back
  const r = feedbackReport({ ...state, actions: journal }, { now: NOW, reconcile: true, sample: 5 });
  assert.deepEqual([r.reviewed, r.right, r.wrong], [4, 1, 3]);
  assert.deepEqual(r.wrongReasons, { timing: 1, none: 1, importance: 1 });
  assert.deepEqual(r.repeatedWrong, [{ org: "shop.example", count: 2 }]);
  assert.equal(r.bookingTimingMistakes, 1);
  assert.equal(r.consequentialFailures, 1);
  assert.deepEqual(r.otherActions, { acknowledge: 1, this_is_mine: 1 });
  assert.deepEqual(feedbackReport({ ...state, actions: journal }, { now: NOW, reconcile: true, sample: 5 }).quietSample, r.quietSample, "the same sample on a re-run");
  assert.ok(r.quietSample.length <= 5 && r.quietSample.length === Math.min(5, r.quietTotal));
});
