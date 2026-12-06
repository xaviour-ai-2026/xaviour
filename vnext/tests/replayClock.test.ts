/**
 * Journal replay and the clock (audit 12 Nov 2026). A card can read differently a week later for no reason but time
 * (a notice raised by its body ages out of "needs you" after seven days). The user's decision or correction on it was
 * recorded with what the card showed then; replay must not drop it as "the card changed" when only the date did.
 * A card that reads differently because the MAIL reads differently is still skipped, never forced.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { handle } from "../src/api/handler.ts";
import { projectSituation } from "../src/clientProjection.ts";
import { combineEvidence, readBodyDeterministic } from "../src/evidence.ts";
import { processPending } from "../src/orchestrator.ts";
import { prepare } from "../src/shadow/intake.ts";
import { cardDigest, journalEntryFor, rebuild, snapshotState, type DurableAction } from "../src/state/durable.ts";
import { createSystem, sync } from "../src/system.ts";
import { ACC, SELF, SESSION } from "./fixture.ts";

const PORTAL = "no-reply@portal.example", T0 = "2026-10-01T08:00:00.000Z", SEEN = "2026-10-02T09:00:00.000Z", DAY = 86_400_000;
const later = (days: number) => new Date(Date.parse(SEEN) + days * DAY).toISOString();

function stored() {
  const sys = createSystem({ now: "2026-10-01T09:00:00.000Z", session: SESSION, selfIdentity: SELF, accounts: [{ accountId: ACC.gmail, source: "gmail" }] });
  sys.graph.add("Sam Rivera", "person", [SELF], "self", "seed");
  const body = "Action required: confirm your tax details by the end of the week.";
  sys.provider.put({ objectId: "rc-0", source: "gmail", accountId: ACC.gmail, containerId: "th-rc-0", kind: "message", author: PORTAL, participants: [PORTAL, SELF], title: "Your weekly digest", body, occurredAt: T0 });
  const e = sys.provider.toEvent("rc-0");
  prepare(sys, e, "notification");
  const r = sys.log.ingest(e);
  assert.equal(r.status, "accepted");
  if (r.status === "accepted") sys.evidence.set(r.event.id, combineEvidence(sys, r.event, readBodyDeterministic(body, { occurredAt: T0 }), { next_move: null, payment_status: null, action_required: "yes", initiated_by_user: null, deadline: null, authored_by_reader: null }, { readAt: T0, attempt: 1 }));
  sync(sys); processPending(sys);
  return snapshotState(sys, [{ accountId: ACC.gmail, email: SELF }]).state;
}
/** The user's tap on the one card, as the binding records it: the card's digest before, and when it happened. */
function tap(state: ReturnType<typeof stored>, verb: "decision" | "correction", body: Record<string, unknown>): { entry: DurableAction; reasonThen: string } {
  const r = rebuild(state, { now: SEEN });
  const sid = r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!, card = projectSituation(r.sys, SESSION, sid)!, digest = cardDigest(r.sys, sid);
  assert.equal(handle(r.sys, SESSION, "POST", `/api/vnext/situations/${sid}/${verb}`, { ...body, version: card.version }).status, 200);
  return { entry: { id: randomUUID(), seq: 9_000, at: SEEN, ...journalEntryFor(r.sys, r.ids, r.maxSeq, sid, verb, body, card.version, digest)! }, reasonThen: card.reasonCode };
}
const cardAt = (state: ReturnType<typeof stored>, actions: DurableAction[], now: string) => {
  const r = rebuild({ ...state, actions }, { now });
  return { card: projectSituation(r.sys, SESSION, r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!)!, report: r.report };
};

test("RC1 'Xaviour got this wrong', said while a notice needed you, still holds after the notice has aged out", () => {
  const state = stored();
  const { entry, reasonThen } = tap(state, "correction", { correction: "xaviour_got_this_wrong", aspect: "importance" });
  assert.equal(reasonThen, "EVIDENCE_ACTION", "the card needed the user when they answered it");
  assert.notEqual(cardAt(state, [], later(9)).card.reasonCode, "EVIDENCE_ACTION", "nine days on, time alone has changed how the card reads");
  for (const days of [0, 3, 9, 30]) {
    const { card, report } = cardAt(state, [entry], later(days));
    assert.deepEqual([report.applied, report.skipped], [1, []], `replayed after ${days} days`);
    assert.equal(card.reasonCode, "USER_FLAGGED", `the user's flag still holds after ${days} days`);
  }
});

test("RC2 without a recorded time the old rule stands, and a card whose mail reads differently is never forced", () => {
  const state = stored();
  const { entry } = tap(state, "correction", { correction: "xaviour_got_this_wrong" });
  const { at: _at, ...untimed } = entry;
  assert.deepEqual(cardAt(state, [untimed], later(9)).report.skipped.map((s) => s.reasons), [["CARD_CHANGED"]], "no time recorded: skipped as before, never guessed");
  // The body is read again and no longer says to act: the card differs from what the user saw, whatever the date.
  const reread = { ...state, evidence: [] };
  assert.deepEqual(cardAt(reread, [entry], later(1)).report.skipped.map((s) => s.reasons), [["CARD_CHANGED"]]);
  // Release 102: "Not relevant" that today's aged-out card no longer offers closes it as Done would (the user's word),
  // instead of being reported as not offered; the card is out of the way either way.
  const gone = tap(state, "correction", { correction: "not_important" }).entry;
  const r = cardAt(state, [gone], later(9));
  assert.deepEqual([r.report.applied, r.report.skipped], [1, []]);
  assert.equal(r.card.candidateSection, "HANDLED", "and the card is out of the way either way");
});

test("RC3 'Remind me' on a notice that later ages out still comes back when due, as it does without a restart", () => {
  const state = stored();
  const until = later(2);
  const { entry } = tap(state, "decision", { action: "defer", until });
  for (const days of [3, 9, 13]) {
    const { card, report } = cardAt(state, [entry], later(days));
    assert.deepEqual([report.applied, report.skipped], [1, []], `replayed after ${days} days`);
    assert.deepEqual([card.candidateSection, card.reasonCode], ["NOW", "DEFER_DUE"], `the reminder is back in front of the user after ${days} days`);
  }
  // Without a recorded time the old guard stands: today's card must offer "Later".
  const { at: _at, ...untimed } = entry;
  assert.deepEqual(cardAt(state, [untimed], later(9)).report.skipped.map((s) => s.reasons), [["CARD_CHANGED"]]);
});

/** A tap at a given time on top of the journal so far (what the binding would record then). */
function tapAt(state: ReturnType<typeof stored>, journal: DurableAction[], now: string, verb: "decision" | "correction", body: Record<string, unknown>): DurableAction {
  const r = rebuild({ ...state, actions: journal }, { now });
  const sid = r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!, card = projectSituation(r.sys, SESSION, sid)!, digest = cardDigest(r.sys, sid);
  assert.equal(handle(r.sys, SESSION, "POST", `/api/vnext/situations/${sid}/${verb}`, { ...body, version: card.version }).status, 200, `${verb} ${JSON.stringify(body)} at ${now}`);
  return { id: randomUUID(), seq: 9_000 + journal.length, at: now, ...journalEntryFor(r.sys, r.ids, r.maxSeq, sid, verb, body, card.version, digest)! };
}

test("RC4 an answer given while a card was deferred still holds after the deferral date has passed", () => {
  const state = stored();
  const defer = tapAt(state, [], SEEN, "decision", { action: "defer", until: later(2) });
  const options = cardAt(state, [defer], later(1)).card;
  const closing = options.correctionOptions.find((o) => ["already_handled", "not_important"].includes(o.correction))!.correction;
  const answer = tapAt(state, [defer], later(1), "correction", { correction: closing });
  assert.equal(cardAt(state, [defer, answer], later(1)).card.candidateSection, "HANDLED", "closed by the user the day after deferring");
  for (const days of [3, 9]) {
    const { card, report } = cardAt(state, [defer, answer], later(days));
    assert.deepEqual([report.applied, report.skipped], [2, []], `both entries replayed after ${days} days`);
    assert.equal(card.candidateSection, "HANDLED", `what the user closed stays closed after ${days} days (never back as a due reminder)`);
  }
});

test("RC5 a reminder still comes due when the answer given during the deferral cannot be replayed", () => {
  const state = stored();
  const defer = tapAt(state, [], SEEN, "decision", { action: "defer", until: later(2) });
  const answer = { ...tapAt(state, [defer], later(1), "correction", { correction: "xaviour_got_this_wrong" }), params: { d: "0000000000000000" } }; // a digest that no longer matches
  const r = rebuild({ ...state, actions: [defer, answer] }, { now: later(3) });
  assert.deepEqual(r.report.skipped.map((s) => s.reasons), [["CARD_CHANGED"]]);
  const sit = r.sys.store.get(r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!);
  assert.deepEqual([sit.state, sit.stateCause], ["needs_user", "DEFER_ELAPSED"], "the stored state says the reminder is due, not still deferred");
});

test("RC6 (release 102) Done, Not relevant and Already handled are replayed even when the card's digest moved", () => {
  const state = stored();
  for (const [verb, body] of [["decision", { action: "acknowledge", close: true }], ["correction", { correction: "already_handled" }]] as const) {
    const { entry } = tap(state, verb, body as Record<string, unknown>);
    const moved = { ...entry, params: { ...entry.params, d: "0000000000000000" } };   // the card reads differently now
    const r = rebuild({ ...state, actions: [moved] }, { now: later(9) });
    assert.deepEqual([r.report.applied, r.report.skipped], [1, []], `${verb} ${JSON.stringify(body)} survives the rebuild`);
    const sit = r.sys.store.get(r.sys.correlator.situationOf(r.ids.toMemory.get(state.events[0]!.id)!)!);
    assert.equal(sit.state, "resolved", "the card stays closed after a refresh");
  }
  // An answer about how the card read (not the user's own closing word) still is not forced onto a changed card.
  const { entry } = tap(state, "correction", { correction: "xaviour_got_this_wrong" });
  assert.deepEqual(rebuild({ ...state, actions: [{ ...entry, params: { ...entry.params, d: "0000000000000000" } }] }, { now: later(9) }).report.skipped.map((s) => s.reasons), [["CARD_CHANGED"]]);
});
