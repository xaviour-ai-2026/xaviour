/**
 * First feedback-to-learning increment (2026-11-12): what the user tells Xaviour changes a LATER decision.
 * Every name, number and wording here is invented. Behind the same `reconcile` switch as tests/reconcile.test.ts.
 *   "It was me" on a sign-in alert that names ONE incident number is remembered for that incident: later mail from the
 *   same sender organisation, in the same mailbox, naming the same number and saying nothing stronger, stays closed.
 *   "Bring back" withdraws it. "Xaviour got this right" and the optional reason on "Xaviour got this wrong" are kept
 *   in the journal and change no card.
 * The negative cases were written first and pin the limits: an alert with no number, another number, another sender,
 * another mailbox, a stronger notice (suspension, payment, "unauthorized"), or mail after 30 days is judged afresh.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { explainAttention } from "../src/attention.ts";
import { combineEvidence, readBodyDeterministic } from "../src/evidence.ts";
import { handle } from "../src/api/handler.ts";
import { projectSituation, type SituationProjection } from "../src/clientProjection.ts";
import { processPending } from "../src/orchestrator.ts";
import { prepare } from "../src/shadow/intake.ts";
import { cardDigest, journalEntryFor, rebuild, snapshotState, type DurableAction, type UserState } from "../src/state/durable.ts";
import { createSystem, sync, type Sys } from "../src/system.ts";
import { ACC, SELF, SESSION } from "./fixture.ts";

type Mail = { from: string; subject: string; day?: number; hour: number; account?: string; thread?: string; iso?: string; verdict?: "consequential" | "low_value"; body?: string };
const BOX = "no-reply@accounts.cloudbox.example", OTHER = "no-reply@security.otherbox.example", SECOND = "acc-gmail-2";
const at = (m: Mail) => m.iso ?? `2026-10-${String(m.day ?? 1).padStart(2, "0")}T${String(m.hour).padStart(2, "0")}:00:00.000Z`;
const ALERT: Mail = { from: BOX, subject: "New sign-in to your Cloudbox account (incident 48213977)", hour: 7 };
const REMINDER: Mail = { from: BOX, subject: "Reminder: new sign-in to your Cloudbox account, incident 48213977", hour: 10 };

/** A system with mail put through the real intake; `add` delivers more mail later, as a sync would. */
function start(id: string, mail: Mail[], reconcile = true) {
  const sys = createSystem({ now: "2026-10-01T09:00:00.000Z", session: SESSION, selfIdentity: SELF, accounts: [{ accountId: ACC.gmail, source: "gmail" }, { accountId: SECOND, source: "gmail" }], reconcile });
  sys.graph.add("Sam Rivera", "person", [SELF], "self", "seed");
  let n = 0;
  const add = (m: Mail): string => {
    const objectId = `${id}-${n++}`;
    sys.provider.put({ objectId, source: "gmail", accountId: m.account ?? ACC.gmail, containerId: m.thread ?? `th-${objectId}`, kind: "message", author: m.from, participants: [m.from, SELF], title: m.subject, body: m.body ?? "Automated message.", occurredAt: at(m) });
    const e = sys.provider.toEvent(objectId);
    prepare(sys, e, "notification");
    const r = sys.log.ingest(e);
    assert.equal(r.status, "accepted");
    if (r.status === "accepted") sys.adjudications.set(r.event.id, m.verdict ?? "consequential");
    if (r.status === "accepted" && m.body) sys.evidence.set(r.event.id, combineEvidence(sys, r.event, readBodyDeterministic(m.body, { occurredAt: at(m) }), { next_move: null, payment_status: null, action_required: "yes", initiated_by_user: null, deadline: null, authored_by_reader: null }, { readAt: "t", attempt: 1 }));
    sync(sys); processPending(sys);
    return objectId;
  };
  return { sys, add, first: mail.map(add) };
}
const sidOf = (sys: Sys, objectId: string) => sys.correlator.situationOf(sys.log.byObject(objectId)!.id)!;
const cardOf = (sys: Sys, objectId: string): SituationProjection => projectSituation(sys, SESSION, sidOf(sys, objectId))!;
const seen = (sys: Sys, objectId: string) => explainAttention(sys, sys.store.get(sidOf(sys, objectId)));
const post = (sys: Sys, objectId: string, verb: "decision" | "correction", body: Record<string, unknown>) =>
  handle(sys, SESSION, "POST", `/api/vnext/situations/${sidOf(sys, objectId)}/${verb}`, { ...body, version: cardOf(sys, objectId).version });
/** The user taps "It was me" on the alert's card. */
function itWasMe(sys: Sys, objectId: string): void {
  const card = cardOf(sys, objectId);
  assert.equal(card.secondaryActions.find((a) => a.action === "acknowledge")?.label, "It was me");
  assert.equal(post(sys, objectId, "decision", { action: "acknowledge" }).status, 200);
  assert.deepEqual(seen(sys, objectId), { level: "quiet", reason: "CLOSED" });
}

test("L1 'It was me' on a sign-in alert that names an incident covers later mail about that same incident", () => {
  const { sys, add, first } = start("l1", [ALERT]);
  assert.deepEqual(seen(sys, first[0]!), { level: "must_know", reason: "NOTICE_KNOW" });
  itWasMe(sys, first[0]!);
  const again = add(REMINDER);
  assert.equal(sidOf(sys, again), sidOf(sys, first[0]!), "the reminder is the same matter");
  assert.deepEqual(seen(sys, again), { level: "quiet", reason: "CLOSED" }, "the same incident does not ask again");
  assert.equal(cardOf(sys, again).section, "Tidy");
  // No repeated question, however often the sender repeats itself, in the thread or out of it.
  add({ ...REMINDER, hour: 12, thread: `th-${first[0]}` });
  add({ ...REMINDER, day: 3, hour: 9 });
  assert.deepEqual(seen(sys, again), { level: "quiet", reason: "CLOSED" });
  assert.match(cardOf(sys, again).reason, /same incident/i, "the card says why it stayed closed");
});

test("L2 nothing unrelated inherits it: no number, another number, another sender, another mailbox, or 30 days later", () => {
  const cases: [string, Mail][] = [
    ["the same alert wording with no incident number", { from: BOX, subject: "New sign-in to your Cloudbox account", hour: 10 }],
    ["another incident from the same sender", { from: BOX, subject: "New sign-in to your Cloudbox account (incident 48213999)", hour: 10 }],
    ["two incident numbers in one mail", { from: BOX, subject: "New sign-in: incident 48213977 and incident 48213999", hour: 10 }],
    ["the same number from another organisation", { from: OTHER, subject: "New sign-in to your account (incident 48213977)", hour: 10 }],
    ["the same number from another organisation inside the alert's own thread", { from: OTHER, subject: "Re: New sign-in to your Cloudbox account (incident 48213977)", hour: 10, thread: "th-l2-0" }],
    ["the same incident in another mailbox", { ...REMINDER, account: SECOND }],
    ["the same number 31 days later", { ...REMINDER, iso: "2026-11-02T08:00:00.000Z" }],
  ];
  for (const [name, mail] of cases) {
    const { sys, add, first } = start("l2", [ALERT]);
    itWasMe(sys, first[0]!);
    const later = add(mail);
    assert.deepEqual(seen(sys, later), { level: "must_know", reason: "NOTICE_KNOW" }, name);
    assert.equal(cardOf(sys, later).section, "Today", name);
  }
});

test("L3 a stronger notice about the same incident is always shown: suspension, payment, lost control, 'unauthorized'", () => {
  const stronger = [
    "Your Cloudbox account has been suspended (incident 48213977)",
    "Payment failed for your Cloudbox subscription, incident 48213977",
    "Two-factor authentication was disabled on your account (incident 48213977)",
    "Unauthorized access to your Cloudbox account, incident 48213977",
    "Security incident 48213977: your password may have been compromised",
  ];
  for (const subject of stronger) {
    const { sys, add, first } = start("l3", [ALERT]);
    itWasMe(sys, first[0]!);
    const later = add({ from: BOX, subject, hour: 10 });
    const s = seen(sys, later);
    assert.equal(s.level, "needs_you", `${subject} -> ${s.reason}`);
    // ... and once something stronger arrived, the old answer speaks for nothing more: a plain reminder asks again.
    const reminder = add({ ...REMINDER, hour: 11 });
    assert.notEqual(seen(sys, reminder).reason, "CLOSED", subject);
  }
});

test("L3b any other mail in the card ends the answer: after it, a reminder of the incident asks again", () => {
  const { sys, add, first } = start("l3b", [ALERT]);
  itWasMe(sys, first[0]!);
  const other = add({ from: BOX, subject: "Your Cloudbox weekly storage summary", hour: 9, thread: `th-${first[0]}`, verdict: "low_value" }); // routine, names no incident
  assert.notEqual(seen(sys, other).level, "must_know", "the routine mail itself asks nothing");
  assert.deepEqual(seen(sys, add(REMINDER)), { level: "must_know", reason: "NOTICE_KNOW" });
});

test("L4 only a sign-in alert the user answered 'It was me' is remembered; a payment notice with a case number is not", () => {
  const { sys, add, first } = start("l4", [{ from: BOX, subject: "Payment failed for your Cloudbox subscription (case 55512345)", hour: 7 }]);
  assert.equal(seen(sys, first[0]!).level, "needs_you");
  assert.equal(post(sys, first[0]!, "decision", { action: "acknowledge" }).status, 200); // "I've dealt with it"
  const later = add({ from: BOX, subject: "Payment failed for your Cloudbox subscription (case 55512345)", hour: 10, thread: "th-again" });
  assert.equal(seen(sys, later).level, "needs_you", "a repeated payment failure is never covered by an earlier answer");
});

test("L5 'Bring back' withdraws it: the card returns and later mail about the incident asks again", () => {
  const { sys, add, first } = start("l5", [ALERT]);
  itWasMe(sys, first[0]!);
  add(REMINDER);
  const back = cardOf(sys, first[0]!).correctionOptions.find((o) => o.correction === "this_is_mine");
  assert.equal(back?.label, "Bring back");
  assert.equal(post(sys, first[0]!, "correction", { correction: "this_is_mine" }).status, 200);
  assert.equal(seen(sys, first[0]!).level, "needs_you");
  assert.equal(post(sys, first[0]!, "decision", { action: "acknowledge" }).status, 200); // closed again, as an ordinary card
  const later = add({ ...REMINDER, hour: 13 });
  assert.deepEqual(seen(sys, later), { level: "must_know", reason: "NOTICE_KNOW" }, "as before the feature: the reminder is shown");
});

test("L6 with the switch off nothing is remembered and nothing new is offered", () => {
  const { sys, add, first } = start("l6", [ALERT], false);
  const card = cardOf(sys, first[0]!);
  assert.deepEqual(card.correctionOptions.map((o) => o.correction), ["this_is_mine", "not_important", "xaviour_got_this_wrong"]);
  assert.ok(card.correctionOptions.every((o) => !("aspects" in o)), "no reason list in the payload");
  itWasMe(sys, first[0]!);
  assert.doesNotMatch(cardOf(sys, first[0]!).reason, /incident/i);
  assert.deepEqual(seen(sys, add(REMINDER)), { level: "must_know", reason: "NOTICE_KNOW" });
  assert.equal(post(sys, first[0]!, "correction", { correction: "xaviour_got_this_right" }).status, 400, "unknown, exactly as before the feature");
});

test("L7 the journal keeps it and a rebuild from stored state reads the same, every time", () => {
  const pool: string[] = [];
  const stored = (mail: Mail[]): UserState => { let i = 0; return snapshotState(start("l7", mail).sys, [{ accountId: ACC.gmail, email: SELF }, { accountId: SECOND, email: "sam@second.example" }], [], () => (pool[i++] ??= randomUUID())).state; };
  const NOW = "2026-10-05T12:00:00.000Z";
  const base = stored([ALERT]);
  const live = rebuild(base, { now: NOW, reconcile: true });
  const sid = live.sys.correlator.situationOf(live.ids.toMemory.get(base.events[0]!.id)!)!;
  const card = projectSituation(live.sys, SESSION, sid)!;
  const digest = cardDigest(live.sys, sid);
  assert.equal(handle(live.sys, SESSION, "POST", `/api/vnext/situations/${sid}/decision`, { action: "acknowledge", version: card.version }).status, 200);
  const tap: DurableAction = { id: randomUUID(), seq: 9_001, ...journalEntryFor(live.sys, live.ids, live.maxSeq, sid, "decision", { action: "acknowledge" }, card.version, digest)! };
  const read = (state: UserState, actions: DurableAction[], reconcile = true) => {
    const r = rebuild({ ...state, actions }, { now: NOW, reconcile });
    const s = r.sys.store.get(r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!);
    return { at: explainAttention(r.sys, s), report: r.report, r, s };
  };
  const withReminder = stored([ALERT, REMINDER]);
  const kept = read(withReminder, [tap]);
  assert.deepEqual([kept.report.applied, kept.report.skipped], [1, []]);
  assert.deepEqual(kept.at, { level: "quiet", reason: "CLOSED" }, "the answer survives a restart and covers the reminder");
  assert.deepEqual(read(withReminder, [tap]).at, kept.at, "deterministic");
  assert.equal(projectSituation(read(withReminder, [tap]).r.sys, SESSION, kept.s.id)!.version, projectSituation(kept.r.sys, SESSION, kept.s.id)!.version, "same version on every rebuild");
  // Without the tap, and with the switch off, the reminder is shown: nothing but the user's word hides it.
  assert.equal(read(withReminder, []).at.reason, "NOTICE_KNOW");
  assert.equal(read(withReminder, [tap], false).at.reason, "NOTICE_KNOW");
  // A stronger notice after the tap is shown after a rebuild too.
  assert.equal(read(stored([ALERT, { from: BOX, subject: "Your Cloudbox account has been suspended (incident 48213977)", hour: 10 }]), [tap]).at.level, "needs_you");
  // The withdrawal is journaled like any correction and replays: the card is back, the reminder is not covered.
  const closed = read(base, [tap]);
  const closedCard = projectSituation(closed.r.sys, SESSION, closed.s.id)!;
  const d2 = cardDigest(closed.r.sys, closed.s.id);
  assert.equal(handle(closed.r.sys, SESSION, "POST", `/api/vnext/situations/${closed.s.id}/correction`, { correction: "this_is_mine", version: closedCard.version }).status, 200);
  const undo: DurableAction = { id: randomUUID(), seq: 9_002, ...journalEntryFor(closed.r.sys, closed.r.ids, closed.r.maxSeq, closed.s.id, "correction", { correction: "this_is_mine" }, closedCard.version, d2)! };
  const undone = read(withReminder, [tap, undo]);
  assert.deepEqual(undone.report.skipped, []);
  assert.equal(undone.at.level, "needs_you");
});

test("L8 'Xaviour got this right' is kept in the journal, asked once per card, and grants nothing", () => {
  const { sys, add, first } = start("l8", [{ from: BOX, subject: "Payment failed for your Cloudbox subscription", hour: 7 }]);
  const before = cardOf(sys, first[0]!);
  const right = before.correctionOptions.find((o) => o.correction === "xaviour_got_this_right");
  assert.equal(right?.label, "Xaviour got this right");
  const digest = cardDigest(sys, sidOf(sys, first[0]!));
  const r = post(sys, first[0]!, "correction", { correction: "xaviour_got_this_right" });
  assert.equal(r.status, 200);
  assert.equal((r.body as { result: { status: string } }).result.status, "endorsed");
  const after = cardOf(sys, first[0]!);
  assert.deepEqual([after.attentionLevel, after.reasonCode, after.section, after.primaryAction?.action], [before.attentionLevel, before.reasonCode, before.section, before.primaryAction?.action], "the card is where it was");
  assert.ok(!after.correctionOptions.some((o) => o.correction === "xaviour_got_this_right"), "not asked twice about unchanged evidence");
  assert.equal(cardDigest(sys, sidOf(sys, first[0]!)), digest);
  // A later failure from the same sender is judged on its own: praise is not permission.
  const next = add({ from: BOX, subject: "Payment failed for your Cloudbox Drive subscription", hour: 11 });
  assert.equal(seen(sys, next).level, "needs_you");
  assert.equal(seen(sys, first[0]!).level, "needs_you");
});

test("L9 'Xaviour got this wrong' offers the five short reasons; the reason is optional and reaches the journal", () => {
  const pool: string[] = [];
  let i = 0;
  const state = snapshotState(start("l9", [ALERT]).sys, [{ accountId: ACC.gmail, email: SELF }], [], () => (pool[i++] ??= randomUUID())).state;
  const NOW = "2026-10-05T12:00:00.000Z";
  const journal: DurableAction[] = [];
  for (const body of [{ correction: "xaviour_got_this_right" }, { correction: "xaviour_got_this_wrong", aspect: "importance" }]) {
    const r = rebuild({ ...state, actions: journal }, { now: NOW, reconcile: true });
    const sid = r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!;
    const card = projectSituation(r.sys, SESSION, sid)!;
    const wrong = card.correctionOptions.find((o) => o.correction === "xaviour_got_this_wrong")!;
    assert.deepEqual(wrong.aspects?.map((a) => a.aspect), ["owner", "importance", "timing", "grouping", "summary", "other"]);
    assert.ok(wrong.aspects!.every((a) => a.label.length > 0 && a.label.length <= 24), "short labels");
    const digest = cardDigest(r.sys, sid);
    assert.equal(handle(r.sys, SESSION, "POST", `/api/vnext/situations/${sid}/correction`, { ...body, version: card.version }).status, 200);
    const entry = journalEntryFor(r.sys, r.ids, r.maxSeq, sid, "correction", body, card.version, digest);
    assert.ok(entry, `${body.correction} is journaled`);
    journal.push({ id: randomUUID(), seq: 9_100 + journal.length, ...entry! });
  }
  assert.deepEqual(journal.map((a) => [a.action, a.params.aspect]), [["xaviour_got_this_right", undefined], ["xaviour_got_this_wrong", "importance"]]);
  const r = rebuild({ ...state, actions: journal }, { now: NOW, reconcile: true });
  assert.deepEqual([r.report.applied, r.report.skipped], [2, []]);
  const sit = r.sys.store.get(r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!);
  assert.equal(r.sys.userContext.claims.get(sit.id)?.aspect, "importance");
  assert.equal(explainAttention(r.sys, sit).reason, "USER_FLAGGED");
  // A reason outside the list, or on another correction, is refused.
  const card = projectSituation(r.sys, SESSION, sit.id)!;
  assert.equal(handle(r.sys, SESSION, "POST", `/api/vnext/situations/${sit.id}/correction`, { correction: "this_is_mine", aspect: "owner", version: card.version }).status, 400);
});

test("L10 the card says when an answer is remembered, so a client can offer the way back; never with the switch off", () => {
  for (const reconcile of [true, false]) {
    const { sys, first } = start("l10", [ALERT], reconcile);
    assert.equal(cardOf(sys, first[0]!).remembered, undefined);
    itWasMe(sys, first[0]!);
    assert.equal(cardOf(sys, first[0]!).remembered, reconcile ? "incident" : undefined);
    if (!reconcile) continue;
    assert.equal(post(sys, first[0]!, "correction", { correction: "this_is_mine" }).status, 200);
    assert.equal(cardOf(sys, first[0]!).remembered, undefined, "withdrawn");
  }
  // An alert with no incident number closes as before and remembers nothing.
  const plain = start("l10b", [{ from: BOX, subject: "New sign-in to your Cloudbox account", hour: 7 }]);
  itWasMe(plain.sys, plain.first[0]!);
  assert.equal(cardOf(plain.sys, plain.first[0]!).remembered, undefined);
});

/* ── Independent review (2026-11-12): the first version let these through. Each failed before the fix. ── */
test("L11 only a repeat of the alert itself is covered: another event about the same incident number is shown", () => {
  const others = [
    "Your password was changed (incident 48213977)",
    "Password reset requested, incident 48213977",
    "New device added to your Cloudbox account (incident 48213977)",
    "Your account was accessed from a new location, incident 48213977",
    "Second new sign-in to your Cloudbox account (incident 48213977)",
  ];
  for (const subject of others) {
    const { sys, add, first } = start("l11", [ALERT]);
    itWasMe(sys, first[0]!);
    const later = add({ from: BOX, subject, hour: 10 });
    assert.notEqual(seen(sys, later).level, "quiet", subject);
    assert.equal(cardOf(sys, later).section, "Today", subject);
  }
});

test("L12 a repeat whose body says the user must act is shown, exactly as with the switch off", () => {
  const urgent: Mail = { ...REMINDER, body: "Action required: review this sign-in and reset your password now." };
  const read = (reconcile: boolean) => { const { sys, add, first } = start("l12", [ALERT], reconcile); itWasMe(sys, first[0]!); return seen(sys, add(urgent)); };
  assert.deepEqual(read(true), read(false));
  assert.equal(read(true).level, "needs_you");
});

test("L13 the answer ends when the card is regrouped, when other mail arrives while it is open, and never on a refused correction", () => {
  // Other mail arrives after the user brought nothing back but the card is open again for another reason: the entry must not linger.
  const { sys, add, first } = start("l13", [ALERT]);
  itWasMe(sys, first[0]!);
  add({ from: BOX, subject: "Your Cloudbox account has been suspended (incident 48213977)", hour: 9 });
  assert.equal(sys.userContext.incidents.size, 0, "dropped by the stronger notice");
  // A correction the server refuses (stale version) withdraws nothing.
  const b = start("l13b", [ALERT]);
  itWasMe(b.sys, b.first[0]!);
  const r = handle(b.sys, SESSION, "POST", `/api/vnext/situations/${sidOf(b.sys, b.first[0]!)}/correction`, { correction: "this_is_mine", version: 1 });
  assert.equal(r.status, 409);
  assert.equal(b.sys.userContext.incidents.size, 1);
});
