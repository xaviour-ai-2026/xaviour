/**
 * Phase 2 tests 22, 23, 24 and 29, plus one supplementary check on pseudonyms (amendment A2):
 * model failure, budget exhaustion, write races, and proof that no raw content is persisted.
 * Synthetic data only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ContextPack } from "../src/contextPack.ts";
import { decide } from "../src/decisionApi.ts";
import { openDecision, runTurn } from "../src/orchestrator.ts";
import { canvas } from "../src/projection.ts";
import { durableSnapshot } from "../src/system.ts";
import { approvePayload, arrive, build, LATER_INBOUND, main, MARTA, OBJECTS, scenario, SESSION } from "./fixture.ts";

test("22 model timeout: the Situation still exists and is marked not fully understood", () => {
  const sys = build();
  sys.model.failNext = "timeout";
  arrive(sys, [OBJECTS.m1!]);
  const sit = main(sys);
  assert.equal(sit.understanding, "partial");
  assert.equal(sit.state, "needs_user");
  assert.equal(sit.stateCause, "NOT_FULLY_UNDERSTOOD");
  assert.ok(sys.turns[0]!.capabilities.some((c) => c.outcome === "cannot_decide:timeout"));
  // The next turn tries again and succeeds: a timeout is a result, not a permanent state.
  runTurn(sys, sit.id, "timer:retry");
  assert.equal(sys.store.get(sit.id).understanding, "full");
});

test("23 budget exhausted: understanding degrades visibly and the canvas is not CLEAR because of it", () => {
  const sys = build();
  sys.model.budget.maxCalls = 0;
  arrive(sys, [OBJECTS.m1!]);
  const sit = main(sys);
  assert.equal(sit.stateCause, "NOT_FULLY_UNDERSTOOD");
  assert.ok(sys.turns[0]!.capabilities.some((c) => c.outcome === "cannot_decide:budget_exceeded"));
  assert.equal(sys.model.calls, 0, "no call was made past the budget");
  const c = canvas(sys, SESSION);
  assert.notEqual(c.status, "CLEAR");
  assert.equal(c.needsYou, 1);
});

test("24 race: a turn that loses a concurrent write retries on fresh state instead of overwriting", () => {
  const { sys, sit } = scenario();
  const before = sys.store.get(sit.id);
  sys.store.beforeSave = (s) => sys.store.bumpContext(s.id); // another writer lands first
  const turn = runTurn(sys, sit.id, "timer:test");
  assert.equal(turn.retries, 1);
  const after = sys.store.get(sit.id);
  assert.equal(after.contextVersion, before.contextVersion + 1, "the concurrent change was kept");
  assert.equal(sys.proposals.latest(sit.id)!.status, "stale", "the retry saw the new context and retired the old proposal");
  openDecision(sys, sit.id);
  assert.equal(sys.proposals.latest(sit.id)!.basedOnContextVersion, after.contextVersion, "the next draft is prepared on the fresh context");
  assert.equal(sys.proposals.all(sit.id).filter((p) => p.status === "presented").length, 1);
});

test("29 no raw content persistence: bodies exist only in the fake provider", () => {
  const { sys, sit } = scenario();
  // Exercise every path that writes: an edit, an approval with execution and echo, and a later inbound.
  const shown = sys.proposals.latest(sit.id)!;
  decide(sys, SESSION, { kind: "edit", situationId: sit.id, proposalId: shown.id, proposalVersion: shown.version, contextVersion: sit.contextVersion, body: "Hi Marta,\n\nThe migration completes 15 November. Private remark ZXCANARY-EDIT.\n\nBest,\nSam" });
  assert.ok(decide(sys, SESSION, approvePayload(sys, sit.id)).ok);
  arrive(sys, [LATER_INBOUND]);

  const persisted = JSON.stringify(durableSnapshot(sys));
  const bodies = sys.provider.allBodies().filter((b) => b.length > 0);
  assert.ok(bodies.length >= 7, "the provider does hold the content");
  assert.doesNotMatch(persisted, /ZXCANARY/, "no canary word from any body reached durable state");
  for (const body of bodies) {
    for (const sentence of body.split(/(?<=[.?!])\s+/).filter((s) => s.length > 25)) {
      assert.ok(!persisted.includes(sentence), `a body sentence was persisted: ${sentence.slice(0, 40)}`);
    }
  }
  assert.doesNotMatch(persisted, /"body"|bodyText/, "no persisted record has a body field");
  assert.doesNotMatch(persisted, /PERSON_\d/, "pseudonym tokens are never persisted");
  // What IS persisted about content: hashes, lengths, references and short derived facts.
  const snap = durableSnapshot(sys) as { proposals: { contentHash: string }[]; events: { providerRef: { objectId: string } }[] };
  assert.ok(snap.proposals.every((p) => /^[0-9a-f]{64}$/.test(p.contentHash)));
  assert.ok(snap.events.some((e) => e.providerRef.objectId === "m1"));
  assert.match(persisted, /Migration completes 15 November/, "a short derived fact is stored");
  assert.match(persisted, /"mode":"ref_only"/);
});

test("30 pseudonym is not identity: tokens differ between packs while partyId stays the same", () => {
  const { sys, sit } = scenario();
  const marta = sys.graph.resolve(MARTA).id;
  const a = new ContextPack("pack-a", 1, sys.graph);
  const b = new ContextPack("pack-b", 2, sys.graph);
  assert.notEqual(a.tokenFor(marta), b.tokenFor(marta));
  assert.equal(a.partyFor(a.tokenFor(marta)), marta);
  assert.equal(b.partyFor(b.tokenFor(marta)), marta);
  assert.equal(a.partyFor(b.tokenFor(marta)), undefined, "a token means nothing outside its own pack");
  // Everything stored about people is keyed by partyId.
  const asks = sys.items.all().filter((i) => i.kind === "ask");
  assert.ok(asks.length > 0 && asks.every((i) => i.kind === "ask" && i.from.startsWith("party-") && i.to.startsWith("party-")));
  assert.ok(sys.store.get(sit.id).parties.every((p) => p.partyId.startsWith("party-")));
});
