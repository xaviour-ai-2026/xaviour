/**
 * Phase 2.5 tests 46-50: drafting on demand, model-suggested resolutions needing confirmation,
 * two-step trust elevation, unsupported-claim protection, and the DerivedFact data classification.
 * Synthetic data only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, TRUST_ACK } from "../src/decisionApi.ts";
import { ItemStore } from "../src/derive.ts";
import { unsupportedClaims } from "../src/guardian.ts";
import { openDecision, prepareStable } from "../src/orchestrator.ts";
import { canvas, situationView } from "../src/projection.ts";
import { durableSnapshot, purgeSituation, sync } from "../src/system.ts";
import { MINUTE } from "../src/util.ts";
import { approvePayload, arrive, build, main, MARTA, OBJECTS, open, scenario, SCENARIO, SESSION } from "./fixture.ts";

const reasons = (r: unknown) => (r as { reasons: string[] }).reasons;
const FIVE = ["m1", "c1", "f1", "k1", "m2"]; // the scenario without the internal pricing note

test("46 drafting is on demand: many upstream events, one strong-model draft", () => {
  const sys = build();
  arrive(sys, FIVE.map((id) => OBJECTS[id]!));
  const sit = main(sys);
  assert.equal(sys.model.draftCalls, 0, "five material changes produced no draft");
  assert.equal(sys.proposals.all(sit.id).length, 0);
  assert.deepEqual([sit.state, sit.stateCause], ["needs_user", "DECISION_NEEDED"]);
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU", "the user is still told, without a draft existing yet");
  assert.ok(sys.turns.every((t) => !t.capabilities.some((c) => c.capabilityId === "comm.prepare")));

  openDecision(sys, sit.id);
  assert.equal(sys.model.draftCalls, 1, "one draft, when the user opened the decision");
  assert.equal(sys.proposals.latest(sit.id)!.status, "presented");
  openDecision(sys, sit.id);
  assert.equal(sys.model.draftCalls, 1, "opening again reuses it");

  // The preparation policy drafts ahead only once a Situation has stopped changing.
  const quiet = build();
  arrive(quiet, SCENARIO.map((id) => OBJECTS[id]!));
  assert.equal(prepareStable(quiet).length, 0, "too fresh to draft unprompted");
  quiet.clock.advance(11 * MINUTE);
  sync(quiet);
  assert.equal(prepareStable(quiet).length, 1);
  assert.ok(quiet.model.draftCalls <= 2, "one draft plus at most one replan, for six upstream events");
  assert.equal(prepareStable(quiet).length, 0, "and not again");
});

test("47 a model's reading alone cannot close an ask: it becomes a suggestion the user confirms or rejects", () => {
  const noNeed = { ...OBJECTS.m1!, objectId: "m6", title: "Re: Data residency question REQ-4471", replyTo: "m2", occurredAt: "2026-10-01T09:20:00.000Z",
    body: "Thanks, we already found the migration date in the portal, no need to reply. Reference ZXCANARY15." };
  const { sys, sit } = scenario();
  arrive(sys, [noNeed]);
  const after = sys.store.get(sit.id);
  assert.deepEqual([after.state, after.stateCause], ["needs_user", "CONFIRM_RESOLVED"], "not resolved, and not quiet");
  assert.equal(canvas(sys, SESSION).status, "NEEDS_YOU");
  assert.notEqual(sys.proposals.latest(sit.id)!.status, "presented", "no reply is offered while it looks settled");
  const view = situationView(sys, SESSION, sit.id)!;
  assert.equal(view.asks[0]!.status, "suggested_answered");
  assert.equal(view.toConfirm.length, 2, "the ask and the user's own commitment both await confirmation");
  assert.deepEqual(reasons(decide(sys, SESSION, { kind: "confirm_resolved", situationId: sit.id, itemId: "item-999" })), ["ITEM"]);

  // Path 1: the user confirms. Only now does it become quiet.
  for (const x of view.toConfirm) assert.ok(decide(sys, SESSION, { kind: "confirm_resolved", situationId: sit.id, itemId: x.id }).ok);
  assert.equal(sys.store.get(sit.id).state, "resolved");
  assert.equal(canvas(sys, SESSION).status, "CLEAR");
  assert.equal(sys.provider.calls.sends, 0);

  // Path 2: the user says it is still open. The other person's message stops counting.
  const b = scenario();
  arrive(b.sys, [noNeed]);
  const ask = situationView(b.sys, SESSION, b.sit.id)!.toConfirm[0]!;
  assert.ok(decide(b.sys, SESSION, { kind: "still_open", situationId: b.sit.id, itemId: ask.id }).ok);
  assert.deepEqual([b.sys.store.get(b.sit.id).state, b.sys.store.get(b.sit.id).stateCause], ["needs_user", "DECISION_NEEDED"]);
  assert.equal(situationView(b.sys, SESSION, b.sit.id)!.asks[0]!.status, "open");
});

test("48 trust elevation needs an explicit second step that states the consequence", () => {
  const { sys, sit } = scenario();
  const marta = sys.graph.resolve(MARTA).id;
  const before = sys.proposals.latest(sit.id)!;
  const asked = decide(sys, SESSION, { kind: "feedback", situationId: sit.id, signal: "this_is_my_team", partyId: marta }) as { status: string; detail: Record<string, unknown> };
  assert.equal(asked.status, "confirmation_required");
  assert.equal(sys.graph.classOf(marta), "customer", "nothing changed on the first request");
  assert.equal(before.status, "presented");
  assert.equal(asked.detail.internalSourcesExposed, 2, "the server states what would become shareable");
  assert.match(String(asked.detail.consequence), /internal-only information could be included/);
  const id = String(asked.detail.elevationId);

  assert.deepEqual(reasons(decide(sys, SESSION, { kind: "confirm_trust_change", situationId: sit.id, elevationId: id, acknowledge: "yes" })), ["ACKNOWLEDGEMENT_REQUIRED"]);
  assert.deepEqual(reasons(decide(sys, SESSION, { kind: "confirm_trust_change", situationId: sit.id, elevationId: "elev-999", acknowledge: TRUST_ACK })), ["ELEVATION"]);
  assert.equal(sys.graph.classOf(marta), "customer");
  assert.doesNotMatch(sys.drafts.get(sys.proposals.latest(sit.id)!)!, /18%/);

  sys.clock.advance(11 * MINUTE);
  assert.deepEqual(reasons(decide(sys, SESSION, { kind: "confirm_trust_change", situationId: sit.id, elevationId: id, acknowledge: TRUST_ACK })), ["ELEVATION_EXPIRED"]);
  assert.equal(sys.graph.classOf(marta), "customer", "an expired request cannot be applied later");

  sync(sys);
  const again = decide(sys, SESSION, { kind: "feedback", situationId: sit.id, signal: "this_is_my_team", partyId: marta }) as { detail: Record<string, unknown> };
  assert.ok(decide(sys, SESSION, { kind: "confirm_trust_change", situationId: sit.id, elevationId: String(again.detail.elevationId), acknowledge: TRUST_ACK }).ok);
  assert.equal(sys.graph.classOf(marta), "my_team");
  assert.equal(sys.proposals.latest(sit.id)!.status, "stale", "everything prepared under the old class is retired");
  assert.deepEqual(reasons(decide(sys, SESSION, { kind: "confirm_trust_change", situationId: sit.id, elevationId: String(again.detail.elevationId), acknowledge: TRUST_ACK })), ["ELEVATION"], "single use");
  // A model can never do this, with or without confirmation.
  assert.equal(sys.graph.claim(marta, "my_company", "model"), "suggested");
  assert.equal(sys.graph.classOf(marta), "my_team");
});

test("49 unsupported claims: a draft may only say what its cited evidence says", () => {
  assert.equal(unsupportedClaims("Hi Marta,\n\nFollowing up on your question:\n- Migration completes 15 November\n\nBest regards,\nSam", ["Migration completes 15 November"], ["Marta Vidal", "Marta"], ["Sam Rivera", "Sam"]).length, 0);
  assert.equal(unsupportedClaims("- We can offer eighteen percent off the renewal", ["Migration completes 15 November"], [], ["Sam Rivera", "Sam"]).length, 1, "in words, with no figure to catch");
  assert.equal(unsupportedClaims("The migration completes 20 December.", ["Migration completes 15 November"], [], ["Sam Rivera", "Sam"]).length, 1);

  const sys = build();
  sys.model.misbehave.addUnsupportedClaim = true;
  arrive(sys, FIVE.map((id) => OBJECTS[id]!));
  const sit = open(sys);
  const shown = sys.proposals.latest(sit.id)!;
  assert.equal(shown.guardian.verdict, "REPLAN", "two replans did not fix it, so it is shown as not sendable");
  assert.ok(shown.guardian.reasons.some((r) => r.code === "UNSUPPORTED_CLAIM"));
  assert.equal(sys.model.draftCalls, 3, "bounded: the first draft and two replans");
  assert.deepEqual(reasons(decide(sys, SESSION, approvePayload(sys, sit.id))), ["UNSUPPORTED_CLAIM"]);
  assert.equal(sys.provider.calls.sends, 0);

  // The user's own words are theirs to add: flagged, and sendable on their decision.
  const edited = decide(sys, SESSION, { kind: "edit", situationId: sit.id, proposalId: shown.id, proposalVersion: shown.version, contextVersion: sit.contextVersion, body: "Hi Marta,\n\nThe migration completes 15 November. Happy to walk you through it on the call.\n\nBest,\nSam" });
  assert.ok(edited.ok);
  assert.ok(sys.proposals.latest(sit.id)!.guardian.reasons.some((r) => r.code === "USER_ADDED_CLAIM"));
  assert.ok(decide(sys, SESSION, approvePayload(sys, sit.id)).ok);
  assert.equal(sys.provider.calls.sends, 1);
});

test("50 DerivedFact is restricted derived metadata: typed, capped, provenanced, correctable, and gone with its Situation", () => {
  const { sys, sit } = scenario();
  const facts = sys.items.all().filter((i) => i.kind === "fact");
  assert.ok(facts.length >= 3);
  for (const f of facts) {
    if (f.kind !== "fact") continue;
    assert.ok(f.text.length <= 160);
    assert.ok(f.value && ["date", "percent", "place"].includes(f.value.type), "a typed value accompanies the label");
    assert.deepEqual([f.tenantId, typeof f.eventId, f.derivedBy], [SESSION.tenantId, "string", "comm.understand@1"], "tenant and provenance are mandatory");
  }
  assert.throws(() => new ItemStore().set("evt-1", "r", [{ ...facts[0]!, derivedBy: "" }], "ok"), /provenance/);

  // Credentials never become facts.
  const leaky = build();
  leaky.model.misbehave.secretInFact = true;
  arrive(leaky, [OBJECTS.m1!]);
  assert.ok(leaky.turns[0]!.capabilities.some((c) => c.outcome === "cannot_decide:unsafe_output"));
  assert.doesNotMatch(JSON.stringify(durableSnapshot(leaky)), /Tr0ub4dor|password/i);

  // User-correctable: a rejected fact stops being used and prepared work is retired.
  const timeline = situationView(sys, SESSION, sit.id)!.facts.find((f) => f.value?.type === "date")!;
  assert.ok(decide(sys, SESSION, { kind: "correct_fact", situationId: sit.id, factId: timeline.id }).ok);
  assert.equal(sys.proposals.latest(sit.id)!.status, "stale");
  assert.ok(!situationView(sys, SESSION, sit.id)!.facts.some((f) => f.id === timeline.id));
  assert.deepEqual(reasons(decide(sys, SESSION, { kind: "correct_fact", situationId: sit.id, factId: timeline.id })), ["FACT"]);

  // Same lifecycle as the Situation: purging it removes its derived items.
  const linked = sys.correlator.activeLinks(sit.id).length;
  assert.equal(purgeSituation(sys, sit.id), linked);
  assert.equal(sys.items.all().length, 0);
  assert.equal(sys.correlator.activeLinks(sit.id).length, 0);
});
