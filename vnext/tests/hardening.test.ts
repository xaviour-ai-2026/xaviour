/**
 * Tests 31-42: added after an independent adversarial review of the first version of the slice.
 * Each one pins a way an invariant could be broken that the original 29 did not exercise:
 * retries, reconnect-required sources, never-checked sources, merges and splits around a send,
 * a model that copies its input or hides what it used, hostile payloads, and a canvas that could
 * have said CLEAR while work was in flight. Synthetic data only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decisionApi.ts";
import { derive } from "../src/derive.ts";
import { check } from "../src/guardian.ts";
import { wake } from "../src/orchestrator.ts";
import { canvas } from "../src/projection.ts";
import { durableSnapshot, sync } from "../src/system.ts";
import type { Proposal } from "../src/types.ts";
import { HOUR, sha256 } from "../src/util.ts";
import { ACC, approvePayload, arrive, build, IKER, LATER_INBOUND, main, MARTA, OBJECTS, open, scenario, SCENARIO, SESSION, UNRELATED } from "./fixture.ts";

const reasons = (r: unknown) => (r as { reasons: string[] }).reasons;
const mutations = (sys: ReturnType<typeof build>) => sys.provider.calls.sends + sys.provider.calls.drafts;

test("31 a retry runs every check again: nothing is skipped because an earlier attempt got part-way", () => {
  const { sys, sit } = scenario();
  const payload = approvePayload(sys, sit.id);
  // The provider drops after the Guardian passed and before the Executor acts.
  sys.store.beforeSave = () => { sys.provider.down.add(ACC.gmail); };
  assert.equal(decide(sys, SESSION, payload).ok, false);
  assert.equal(sys.decisions.length, 1, "a decision record exists from the first attempt");
  assert.equal(mutations(sys), 0);

  assert.deepEqual(reasons(decide(sys, SESSION, payload)), ["SOURCE_NOT_FRESH"], "retry with the source still down");
  assert.deepEqual(reasons(decide(sys, SESSION, { ...payload, contentHash: "f".repeat(64) })), ["CONTENT_MISMATCH"]);
  assert.deepEqual(reasons(decide(sys, SESSION, { ...payload, contextVersion: -5 })), ["STALE_CONTEXT"]);

  sys.provider.down.delete(ACC.gmail);
  arrive(sys, [LATER_INBOUND]); // the conversation moves on: the old version is now stale
  assert.deepEqual(reasons(decide(sys, SESSION, payload)), ["STALE_PROPOSAL"]);
  assert.equal(mutations(sys), 0, "no attempt reached the provider");

  assert.equal(decide(sys, SESSION, approvePayload(sys, sit.id)).ok, true);
  assert.equal(sys.provider.calls.sends, 1);
});

test("32 freshness fails closed for a reconnect-required source and for a cited source that is down", () => {
  const a = scenario();
  a.sys.leases.fail(ACC.gmail, "gmail", "invalid_grant", true); // provider still reachable, but access was revoked
  assert.equal(canvas(a.sys, SESSION).status, "DISCONNECTED");
  assert.deepEqual(reasons(decide(a.sys, SESSION, approvePayload(a.sys, a.sit.id))), ["SOURCE_NOT_FRESH"]);
  assert.equal(mutations(a.sys), 0);

  const b = scenario();
  b.sys.provider.down.add(ACC.files); // the destination is fine; the document the reply relies on cannot be re-read
  assert.ok(b.sys.leases.isLive(ACC.files), "the lease clock still says live");
  assert.deepEqual(reasons(decide(b.sys, SESSION, approvePayload(b.sys, b.sit.id))), ["SOURCE_NOT_FRESH"]);
  assert.deepEqual(reasons(decide(b.sys, SESSION, approvePayload(b.sys, b.sit.id))), ["SOURCE_NOT_FRESH"], "and again on retry");
  assert.equal(mutations(b.sys), 0);
});

test("33 a source that was never successfully checked is listed as such and the canvas is not CLEAR", () => {
  const sys = build();
  sys.provider.down.add(ACC.gmail);
  sync(sys);
  const c = canvas(sys, SESSION);
  assert.equal(c.status, "DEGRADED");
  assert.deepEqual(c.sources.find((s) => s.source === "gmail"), { source: "gmail", state: "not_current", asOf: "never" });
  assert.equal(canvas(build(), SESSION).status, "DEGRADED", "before any connector pass nothing is known to be fresh");
});

test("34 one reply per inbound survives a merge and a split", () => {
  // (a) Unknown outcome, then the user merges the Situation into another one.
  const a = scenario();
  arrive(a.sys, [UNRELATED]);
  const other = a.sys.store.all(SESSION).find((s) => s.id !== a.sit.id)!;
  a.sys.provider.failSend = "after_start_unknown";
  decide(a.sys, SESSION, approvePayload(a.sys, a.sit.id));
  a.sys.provider.failSend = "none";
  assert.ok(decide(a.sys, SESSION, { kind: "merge", situationId: other.id, otherSituationId: a.sit.id }).ok);
  const survivor = a.sys.store.get(other.id);
  assert.equal(survivor.hold, "EXECUTION_OUTCOME_UNKNOWN", "the unresolved send follows the conversation into the survivor");
  assert.equal(survivor.state, "needs_user");
  assert.notEqual(a.sys.proposals.latest(other.id)?.status, "presented", "nothing new is prepared while it is unresolved");
  assert.equal(a.sys.provider.calls.sends, 1);

  // (b) The user splits a message out (leaving a cannot-link), then approves. The echo must still come home.
  const b = scenario();
  decide(b.sys, SESSION, { kind: "split", situationId: b.sit.id, eventId: b.sys.log.byObject("m2")!.id });
  assert.ok(decide(b.sys, SESSION, approvePayload(b.sys, b.sit.id)).ok);
  const after = b.sys.store.get(b.sit.id);
  assert.equal(after.state, "resolved");
  const echo = b.sys.log.events.find((e) => e.meta.executionRef)!;
  assert.equal(b.sys.correlator.situationOf(echo.id), b.sit.id);
  assert.notEqual(b.sys.proposals.latest(b.sit.id)!.status, "presented");
  assert.equal(b.sys.provider.calls.sends, 1);

  // (c) A hand-built second proposal answering the same message is blocked by the send ledger.
  const sent = b.sys.proposals.latest(b.sit.id)!;
  const again: Proposal = { ...structuredClone(sent), version: sent.version + 1, status: "presented", verified: false, basedOnContextVersion: after.contextVersion };
  b.sys.drafts.set(again, "Hi Marta, again.");
  again.contentHash = sha256("Hi Marta, again.");
  assert.ok(check(b.sys, again, "authoritative", "Hi Marta, again.").reasons.some((r) => r.code === "DUPLICATE_ACTION"));
});

test("35 a model that copies its input cannot make content durable", () => {
  const sys = build();
  sys.model.misbehave.echoInput = true;
  arrive(sys, [OBJECTS.m1!]);
  const sit = main(sys);
  assert.equal(sit.stateCause, "NOT_FULLY_UNDERSTOOD");
  assert.ok(sys.turns[0]!.capabilities.some((c) => c.outcome === "cannot_decide:unsafe_output"));
  const persisted = JSON.stringify(durableSnapshot(sys));
  assert.doesNotMatch(persisted, /ZXCANARY|PERSON_\d|ahead of the review call/);
  assert.equal(sys.items.all().length, 0, "the whole reading was refused, not partly stored");
});

test("36 a model that hides what it used does not defeat the disclosure check", () => {
  const sys = build();
  sys.model.misbehave.omitCitations = true; // the draft still contains the internal figure, but claims no sources
  arrive(sys, SCENARIO.map((id) => OBJECTS[id]!));
  const sit = open(sys);
  assert.ok(sys.turns.some((t) => t.notes.includes("INTERNAL_EVIDENCE_WITHHELD")), "what the recipient may not see was withheld, whatever the model claims to cite");
  const shown = sys.proposals.latest(sit.id)!;
  assert.doesNotMatch(sys.drafts.get(shown)!, /18%/);
  assert.ok(shown.citedFactIds.length > 0, "citations are decided by the system, not by the model");
});

test("37 hostile or malformed decisions are refused cleanly and change nothing", () => {
  const { sys, sit } = scenario();
  arrive(sys, [UNRELATED]);
  const other = sys.store.all(SESSION).find((s) => s.id !== sit.id)!;
  const payload = approvePayload(sys, sit.id);
  const marta = sys.graph.resolve(MARTA).id;
  const stranger = sys.graph.resolve("vendor@northpeak.example").id;
  const cases: [unknown, string][] = [
    [{ kind: "constructor", situationId: sit.id }, "UNKNOWN_KIND"],
    [{ kind: "__proto__", situationId: sit.id }, "UNKNOWN_KIND"],
    [{ kind: ["approve"], situationId: sit.id }, "UNKNOWN_KIND"],
    [{ ...payload, proposalVersion: String(payload.proposalVersion) }, "FIELD_TYPES"],
    [{ ...payload, proposalId: { toString: () => payload.proposalId } }, "FIELD_TYPES"],
    [{ kind: "merge", situationId: sit.id, otherSituationId: sit.id }, "CANNOT_MERGE"],
    [{ kind: "unmerge", situationId: sit.id, mergeId: "merge-999" }, "MERGE"],
    [{ kind: "split", situationId: sit.id, eventId: "evt-999" }, "EVENT"],
    [{ kind: "feedback", situationId: sit.id, signal: "__proto__", partyId: marta }, "SIGNAL"],
    [{ kind: "feedback", situationId: sit.id, signal: "this_is_my_team", partyId: stranger }, "PARTY"],
    [{ kind: "defer", situationId: sit.id, until: "2020-01-01T00:00:00.000Z" }, "UNTIL"],
    [{ kind: "defer", situationId: sit.id, until: "whenever <script>" }, "UNTIL"],
  ];
  for (const [input, code] of cases) {
    const res = decide(sys, SESSION, input); // must not throw
    assert.equal(res.ok, false, JSON.stringify(input));
    assert.deepEqual(reasons(res), [code]);
  }
  // Same user id under a different tenant is a different person.
  assert.equal((decide(sys, { tenantId: "t-other", userId: SESSION.userId }, payload) as { error: string }).error, "not_found");
  // A tombstone cannot be merged into, or acted on.
  assert.ok(decide(sys, SESSION, { kind: "merge", situationId: sit.id, otherSituationId: other.id }).ok);
  assert.deepEqual(reasons(decide(sys, SESSION, { kind: "merge", situationId: other.id, otherSituationId: sit.id })), ["SITUATION_MERGED"]);
  assert.equal(sys.graph.classOf(marta), "customer");
  assert.equal(mutations(sys), 0);
});

test("38 unmerge restores the original grouping even for events that arrived in between", () => {
  const { sys, sit } = scenario();
  arrive(sys, [UNRELATED]);
  const b = sys.store.all(SESSION).find((s) => s.id !== sit.id)!;
  const mergeB = decide(sys, SESSION, { kind: "merge", situationId: sit.id, otherSituationId: b.id }) as { detail: Record<string, unknown> };
  // A new message in the absorbed conversation arrives while merged. The clock is deliberately not advanced.
  arrive(sys, [{ ...UNRELATED, objectId: "u2", title: "Re: Data residency question for Northpeak", body: "Any update? Reference ZXCANARY11.", replyTo: "u1" }]);
  assert.equal(sys.correlator.situationOf(sys.log.byObject("u2")!.id), sit.id);
  // A third, separate Situation is merged in afterwards. Undoing the first merge must not disturb it.
  arrive(sys, [{ ...UNRELATED, objectId: "w1", containerId: "th-7", author: "ops@westfield.example", participants: ["ops@westfield.example", "sam@syncorp.example"], title: "Invoice schedule", body: "Schedule attached. Reference ZXCANARY12." }]);
  const c = sys.store.all(SESSION).find((s) => s.id !== sit.id && s.id !== b.id)!;
  assert.ok(decide(sys, SESSION, { kind: "merge", situationId: sit.id, otherSituationId: c.id }).ok);

  assert.ok(decide(sys, SESSION, { kind: "unmerge", situationId: sit.id, mergeId: String(mergeB.detail.mergeId) }).ok);
  const objectsOf = (id: string) => sys.correlator.eventsOf(id).map((e) => e.providerRef.objectId).sort();
  assert.deepEqual(objectsOf(b.id), ["u1", "u2"], "the late arrival went home with its conversation");
  assert.ok(objectsOf(sit.id).includes("w1") && !objectsOf(sit.id).includes("u1"), "the other merge is untouched");
  assert.equal(sys.store.get(c.id).state, "merged");
  assert.equal(sys.correlator.links.filter((l) => l.status === "active").length, sys.log.events.filter((e) => e.source !== "user").length, "every event has exactly one active link");
});

test("39 the fake Executor keeps the engine's guarantees: confirmation, single use, one execution, ownership", () => {
  const { sys } = scenario();
  const ex = sys.executor;
  const draft = ex.propose(SESSION, { type: "CREATE_DRAFT", accountId: ACC.gmail, containerId: "th-1", to: [MARTA], body: "Hello." }, "ai_recommendation");
  assert.ok(draft.ok);
  const made = ex.execute(SESSION, draft.proposalId, "k");
  assert.ok(made.ok);
  const send = ex.propose(SESSION, { type: "SEND_EMAIL", accountId: ACC.gmail, containerId: "th-1", draftId: made.result.draftId!, revision: made.result.revision! }, "user");
  assert.ok(send.ok);
  assert.equal(ex.propose({ tenantId: "t-other", userId: "u-eve" }, { type: "CREATE_DRAFT", accountId: ACC.gmail, containerId: "th-1", to: [MARTA], body: "x" }, "user").ok, false, "another user's account");

  const unconfirmed = ex.execute(SESSION, send.proposalId, "k1");
  assert.deepEqual([unconfirmed.ok, (unconfirmed as { reason: string }).reason], [false, "CONFIRMATION_REQUIRED"]);
  assert.equal(ex.execute({ tenantId: "t-other", userId: "u-eve" }, send.proposalId, "k2").ok, false);
  assert.equal(sys.provider.calls.sends, 0);

  ex.confirm(SESSION, send.proposalId);
  assert.equal(ex.execute(SESSION, send.proposalId, "k3").ok, true);
  assert.equal(ex.confirmations.filter((c) => !c.consumedBy).length, 0, "the confirmation was consumed");
  const again = ex.execute(SESSION, send.proposalId, "k4");
  assert.deepEqual([again.ok, (again as { reason: string }).reason], [false, "ALREADY_EXECUTED"]);
  assert.equal((ex.execute(SESSION, send.proposalId, "k3") as { status: string }).status, "already_executed", "same key replays the result");
  assert.equal(sys.provider.calls.sends, 1);
});

test("40 the canvas is not CLEAR while work is in flight or a deferral has run out; unresolved things cannot be deferred", () => {
  const { sys, sit } = scenario();
  const soon = new Date(sys.clock.nowMs() + HOUR).toISOString();
  assert.ok(decide(sys, SESSION, { kind: "defer", situationId: sit.id, until: soon }).ok);
  const set = canvas(sys, SESSION);
  assert.deepEqual([set.status, set.deferred], ["CLEAR", 1]);
  assert.match(set.message, /1 set aside for later/, "a deferral is said, not hidden");
  sys.clock.advance(2 * HOUR);
  sync(sys);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU", "an elapsed deferral counts even before a timer runs");
  wake(sys);
  assert.equal(sys.store.get(sit.id).state, "needs_user");

  for (const state of ["acting", "verifying", "forming"] as const) {
    const s = sys.store.get(sit.id); s.state = state; sys.store.save(s, s.version);
    assert.equal(canvas(sys, SESSION).status, "CHECKING", state);
  }

  const partial = build();
  partial.model.failNext = "timeout";
  arrive(partial, [OBJECTS.m1!]);
  assert.deepEqual(reasons(decide(partial, SESSION, { kind: "defer", situationId: main(partial).id, until: new Date(partial.clock.nowMs() + HOUR).toISOString() })), ["CANNOT_DEFER_UNRESOLVED"]);
  const held = scenario();
  held.sys.provider.failSend = "after_start_unknown";
  decide(held.sys, SESSION, approvePayload(held.sys, held.sit.id));
  assert.deepEqual(reasons(decide(held.sys, SESSION, { kind: "defer", situationId: held.sit.id, until: new Date(held.sys.clock.nowMs() + HOUR).toISOString() })), ["CANNOT_DEFER_UNRESOLVED"]);
  assert.deepEqual(reasons(decide(held.sys, SESSION, { kind: "dismiss", situationId: held.sit.id })), ["CANNOT_DISMISS_UNRESOLVED"]);
});

test("41 disclosure is judged per recipient: something one outsider saw is not shareable with every outsider", () => {
  const { sys, sit } = scenario();
  const iker = sys.graph.resolve(IKER).id;
  // The user reclassifies the teammate as external. The internal chat is then "seen by an external party".
  assert.ok(decide(sys, SESSION, { kind: "feedback", situationId: sit.id, signal: "this_is_external", partyId: iker }).ok);
  assert.equal(sys.graph.classOf(iker), "unknown_external");
  assert.equal(sys.proposals.latest(sit.id)!.status, "stale", "the change of class retired the prepared reply");
  open(sys);
  const shown = sys.proposals.latest(sit.id)!;
  assert.equal(shown.status, "presented");
  assert.ok(shown.basedOnContextVersion === sys.store.get(sit.id).contextVersion, "the new reply is built on the changed context");
  assert.doesNotMatch(sys.drafts.get(shown)!, /18%/, "the customer was never part of that chat, so it stays out");
  assert.ok(derive(sys.correlator, sys.items, sys.graph, sit.id).facts.some((f) => f.topic === "pricing"), "the fact still exists; it is only withheld");
});

test("42 Guardian check catalogue: each deterministic check fires on its own", () => {
  const { sys, sit } = scenario();
  const good = sys.proposals.latest(sit.id)!;
  const body = sys.drafts.get(good)!;
  const codes = (p: Proposal, text: string | null = body) => check(sys, p, "authoritative", text).reasons.map((r) => r.code);
  const clean = codes(good);
  assert.deepEqual(clean.filter((c) => !["EXTERNAL_RECIPIENT", "CONFIRMATION_REQUIRED"].includes(c)), [], "the real proposal has only user-satisfiable reasons");

  assert.ok(codes({ ...good, action: { ...good.action, accountId: "acc-unknown" } }).includes("ACCOUNT_MISMATCH"));
  assert.ok(codes({ ...good, action: { ...good.action, containerId: "th-elsewhere" } }).includes("DESTINATION_NOT_IN_SITUATION"));
  assert.ok(codes({ ...good, basedOnContextVersion: good.basedOnContextVersion - 1 }).includes("STALE_CONTEXT"));
  assert.ok(codes(good, body + " PS").includes("CONTENT_CHANGED"));
  assert.ok(codes(good, null).includes("CONTENT_UNAVAILABLE"));
  const invented = body.replace("15 November", "20 December");
  assert.ok(codes({ ...good, contentHash: sha256(invented) }, invented).includes("UNSUPPORTED_CLAIM"));
  const internal = sys.log.byObject("c2")!;
  assert.ok(codes({ ...good, citedEvidence: [...good.citedEvidence, { id: "ev:x", eventId: internal.id, provider: internal.providerRef, originClass: "internal_only", content: { mode: "ref_only" } }] }).includes("INTERNAL_EVIDENCE_CITED"));
  // The cited document changes at the source after the proposal was prepared.
  sys.provider.put({ ...OBJECTS.f1!, body: "Approved for customers. The migration completes on 30 November. Reference ZXCANARY13." });
  assert.ok(codes(good).includes("EVIDENCE_CHANGED"));
  assert.equal(sys.provider.calls.sends, 0);
});

test("43 one reply per ask: later chatter in the thread does not earn a second send, and an open ask is never shown as quiet", () => {
  const { sys, sit } = scenario();
  const shown = sys.proposals.latest(sit.id)!;
  decide(sys, SESSION, { kind: "edit", situationId: sit.id, proposalId: shown.id, proposalVersion: shown.version, contextVersion: sit.contextVersion, body: "Hi Marta, I will come back to you shortly." });
  assert.ok(decide(sys, SESSION, approvePayload(sys, sit.id)).ok);
  const after = sys.store.get(sit.id);
  assert.deepEqual([after.state, after.stateCause], ["needs_user", "REPLIED_ASK_STILL_OPEN"]);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU", "the ask is still open, so the canvas says so");
  // A teammate posts something unrelated in the same thread.
  arrive(sys, [{ ...OBJECTS.m2!, objectId: "m5", body: "FYI I am out tomorrow. Reference ZXCANARY14.", occurredAt: "2026-10-01T09:10:00.000Z" }]);
  assert.notEqual(sys.proposals.latest(sit.id)!.status, "presented", "no second reply to the same ask is prepared");
  assert.equal(sys.provider.calls.sends, 1);
});

test("44 a failed turn leaves its event pending: the canvas shows CHECKING and a retry does not place it twice", () => {
  const sys = build();
  sys.provider.put(structuredClone(OBJECTS.m1!));
  sync(sys);
  const real = sys.model.extract.bind(sys.model);
  sys.model.extract = () => { throw new Error("unexpected failure inside a turn"); };
  assert.throws(() => arrive(sys, []));
  assert.equal(canvas(sys, SESSION).status, "CHECKING");
  assert.equal(sys.log.pendingFor(SESSION), 1);
  sys.model.extract = real;
  arrive(sys, []);
  assert.equal(sys.correlator.links.length, 1);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
});

test("45 a model cannot smuggle text through an enum field, and replaying a decision needs the same decision", () => {
  const sys = build();
  sys.model.misbehave.echoInTopics = true;
  arrive(sys, [OBJECTS.m1!]);
  assert.ok(sys.turns[0]!.capabilities.some((c) => c.outcome === "cannot_decide:unsafe_output"));
  assert.doesNotMatch(JSON.stringify(durableSnapshot(sys)), /ZXCANARY|PERSON_\d/);

  const done = scenario();
  const payload = approvePayload(done.sys, done.sit.id);
  assert.ok(decide(done.sys, SESSION, payload).ok);
  assert.deepEqual(reasons(decide(done.sys, SESSION, { ...payload, contentHash: "a".repeat(64) })), ["DECISION_MISMATCH"]);
  // A proposal id that belongs to a different Situation is not found through this one.
  arrive(done.sys, [UNRELATED]);
  const other = done.sys.store.all(SESSION).find((s) => s.id !== done.sit.id)!;
  assert.deepEqual(reasons(decide(done.sys, SESSION, { ...payload, situationId: other.id })), ["PROPOSAL"]);
  assert.equal(done.sys.store.all({ tenantId: "t-other", userId: SESSION.userId }).length, 0, "the store is scoped by tenant and user");
  assert.equal(done.sys.provider.calls.sends, 1);
});
