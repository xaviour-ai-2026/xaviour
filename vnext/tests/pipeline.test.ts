/**
 * Phase 2 tests 1-8 and 26: events, correlation, reversible merge and split, asks, boundary, and
 * the CHECKING status. Synthetic data only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { derive } from "../src/derive.ts";
import { decide } from "../src/decisionApi.ts";
import { processPending } from "../src/orchestrator.ts";
import { canvas, situationView } from "../src/projection.ts";
import { sync } from "../src/system.ts";
import { arrive, build, main, OBJECTS, scenario, SESSION, UNRELATED } from "./fixture.ts";

const d = (sys: ReturnType<typeof build>, id: string) => derive(sys.correlator, sys.items, sys.graph, id);

test("01 duplicate delivery: the second copy is dropped and only one link exists", () => {
  const sys = build();
  sys.provider.put(structuredClone(OBJECTS.m1!));
  const first = sys.log.ingest(sys.provider.toEvent("m1"));
  const second = sys.log.ingest(sys.provider.toEvent("m1"));
  assert.equal(first.status, "accepted");
  assert.equal(second.status, "duplicate");
  processPending(sys);
  assert.equal(sys.log.events.length, 1);
  assert.equal(sys.correlator.links.length, 1);
});

test("02 correlation: six related events from four sources form one Situation, with tier and basis recorded", () => {
  const { sys, sit } = scenario();
  const mine = sys.store.all(SESSION);
  assert.equal(mine.length, 1);
  const links = sys.correlator.activeLinks(sit.id);
  assert.equal(links.length, 6);
  const by = (objectId: string) => links.find((l) => l.eventId === sys.log.byObject(objectId)!.id)!;
  assert.deepEqual([by("c1").tier, by("f1").tier, by("k1").tier, by("m2").tier, by("c2").tier], ["T2", "T1", "T2", "T1", "T1"]);
  assert.ok(by("c1").basis.includes("shared_token:REQ-4471") && by("c1").basis.includes("participant_overlap"));
  assert.ok(by("f1").basis.includes("object_cited"));
  assert.ok(by("m2").basis.includes("same_container"));
  assert.ok(links.every((l) => l.createdBy === "correlator@1" && l.status === "active"));
});

test("03 unrelated event with a similar topic becomes its own Situation with a relatedTo edge", () => {
  const { sys, sit } = scenario();
  arrive(sys, [UNRELATED]);
  const all = sys.store.all(SESSION);
  assert.equal(all.length, 2);
  const other = all.find((s) => s.id !== sit.id)!;
  assert.deepEqual(other.relatedTo, [sit.id]);
  assert.equal(sys.correlator.activeLinks(sit.id).length, 6);
});

test("04 merge then unmerge restores both Situations with their asks intact", () => {
  const { sys, sit } = scenario();
  arrive(sys, [UNRELATED]);
  const other = sys.store.all(SESSION).find((s) => s.id !== sit.id)!;
  const before = { a: d(sys, sit.id).asks.map((x) => x.id), b: d(sys, other.id).asks.map((x) => x.id) };
  const merged = decide(sys, SESSION, { kind: "merge", situationId: sit.id, otherSituationId: other.id });
  assert.ok(merged.ok);
  assert.equal(sys.store.get(other.id).state, "merged");
  assert.equal(sys.store.get(other.id).lineage.mergedInto, sit.id);
  const undone = decide(sys, SESSION, { kind: "unmerge", situationId: sit.id, mergeId: String((merged as { detail?: Record<string, unknown> }).detail?.mergeId) });
  assert.ok(undone.ok);
  assert.notEqual(sys.store.get(other.id).state, "merged");
  assert.deepEqual(d(sys, sit.id).asks.map((x) => x.id), before.a);
  assert.deepEqual(d(sys, other.id).asks.map((x) => x.id), before.b);
  assert.ok(sys.correlator.merges[0]!.undoneAt, "the merge record is kept and marked undone, not erased");
});

test("05 split: the link is retracted, a new Situation is created, and the cannot-link constraint holds for the next event", () => {
  const { sys, sit } = scenario();
  const pricing = sys.log.byObject("c2")!;
  const res = decide(sys, SESSION, { kind: "split", situationId: sit.id, eventId: pricing.id });
  assert.ok(res.ok);
  const created = String((res as { detail?: Record<string, unknown> }).detail?.newSituationId);
  assert.equal(sys.store.get(created).lineage.splitFrom, sit.id);
  const old = sys.correlator.links.find((l) => l.eventId === pricing.id && l.situationId === sit.id)!;
  assert.equal(old.status, "retracted");
  assert.equal(old.reason, "user_split");
  // The next message in that chat must not be pulled back into the original Situation.
  arrive(sys, [{ ...OBJECTS.c2!, objectId: "c3", title: "REQ-4471 pricing follow-up", body: "One more internal remark. Reference ZXCANARY10.", occurredAt: "2026-10-01T08:45:00.000Z" }]);
  assert.equal(sys.correlator.situationOf(sys.log.byObject("c3")!.id), created);
  assert.ok(!d(sys, sit.id).facts.some((f) => f.topic === "pricing"), "the pricing fact left with its evidence");
});

test("06 asks survive a wrong merge: both remain open and both are shown", () => {
  const { sys, sit } = scenario();
  arrive(sys, [UNRELATED]);
  const other = sys.store.all(SESSION).find((s) => s.id !== sit.id)!;
  decide(sys, SESSION, { kind: "merge", situationId: sit.id, otherSituationId: other.id });
  const open = d(sys, sit.id).openForUser.asks;
  assert.equal(open.length, 2);
  assert.equal(new Set(open.map((a) => a.from)).size, 2, "two different people are still owed an answer");
  assert.equal(situationView(sys, SESSION, sit.id)!.asks.filter((a) => a.status !== "answered_by_other").length, 2);
});

test("07 partial answer: the teammate's reply covers one topic, and the remainder is stated", () => {
  const { sys, sit } = scenario();
  const ask = d(sys, sit.id).asks[0]!;
  assert.equal(ask.status, "partially_answered");
  assert.deepEqual(ask.remaining, ["timeline"]);
  assert.match(situationView(sys, SESSION, sit.id)!.narrative[0]!, /Already answered in part; still open: timeline/);
  assert.equal(d(sys, sit.id).commitments[0]!.status, "open", "the user's own commitment to confirm the date is tracked");
});

test("08 boundary: the Situation is mixed and each piece of evidence has the right origin class", () => {
  const { sys, sit } = scenario();
  assert.equal(sit.boundary, "mixed");
  const origin = Object.fromEntries(situationView(sys, SESSION, sit.id)!.evidence.map((e) => [e.title, e.originClass]));
  assert.equal(origin["Data residency question REQ-4471"], "shared_external");
  assert.equal(origin["REQ-4471 residency note"], "internal_only");
  assert.equal(origin["Residency note REQ-4471"], "shared_external");
  assert.equal(origin["REQ-4471 pricing guardrail"], "internal_only");
  assert.equal(sit.assessment.importance, "high");
  assert.equal(sit.assessment.risk, "high");
});

test("26 CHECKING: an accepted event that has not been processed keeps the canvas from saying CLEAR", () => {
  const sys = build();
  sync(sys);
  assert.equal(canvas(sys, SESSION).status, "CLEAR", "nothing has arrived and every source was just checked");
  sys.provider.put(structuredClone(OBJECTS.m1!));
  sync(sys); // accepted into the log, not processed yet
  const c = canvas(sys, SESSION);
  assert.equal(c.status, "CHECKING");
  assert.equal(c.pendingEvents, 1);
  assert.notEqual(c.message, "Nothing needs you.");
  processPending(sys);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  assert.equal(main(sys).state, "needs_user");
});
