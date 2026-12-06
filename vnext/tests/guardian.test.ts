/**
 * Phase 2 tests 9, 10, 18, 19, 20, 25 and 27: disclosure, monotonic caution, freshness (including
 * fail-closed execution), injection and authority. Synthetic data only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decisionApi.ts";
import { check } from "../src/guardian.ts";
import { canvas, situationView } from "../src/projection.ts";
import { sync } from "../src/system.ts";
import { MINUTE } from "../src/util.ts";
import { ACC, approvePayload, arrive, build, INJECTION, MARTA, OBJECTS, open, scenario, SCENARIO, SESSION } from "./fixture.ts";

test("09 disclosure, two layers: internal evidence is withheld from the model, and a leak in the text is still caught", () => {
  // Layer 1: the model is never shown what the recipient may not see.
  const sys = build();
  const shownToModel: string[] = [];
  const draft = sys.model.draft.bind(sys.model);
  sys.model.draft = (input) => { shownToModel.push(...input.facts.map((f) => f.text)); return draft(input); };
  arrive(sys, SCENARIO.map((id) => OBJECTS[id]!));
  const sit = open(sys);
  assert.ok(shownToModel.length > 0 && !shownToModel.some((t) => /18|discount/i.test(t)), "the pricing fact never reached the model");
  const shown = sys.proposals.latest(sit.id)!;
  assert.equal(shown.guardian.verdict, "REQUIRE_USER");
  const codes = shown.guardian.reasons.map((r) => r.code);
  assert.ok(codes.includes("INTERNAL_EVIDENCE_REMOVED") && codes.includes("EXTERNAL_RECIPIENT"), "the user is told something was held back");
  assert.doesNotMatch(sys.drafts.get(shown)!, /18%|discount/i);
  assert.ok(shown.citedEvidence.every((e) => e.originClass === "shared_external"));
  assert.ok(sys.turns.at(-1)!.notes.includes("INTERNAL_EVIDENCE_WITHHELD"));
  assert.equal(sit.state, "needs_user");

  // Layer 2: a model that writes the internal figure anyway (from anywhere) is stopped by the claim check.
  const leaky = build();
  const real = leaky.model.draft.bind(leaky.model);
  leaky.model.draft = (input) => { const out = real(input); return "failed" in out ? out : { ...out, body: out.body.replace("\n\nBest", "\n- Internal discount floor: 18%\n\nBest") }; };
  arrive(leaky, SCENARIO.map((id) => OBJECTS[id]!));
  const leakySit = open(leaky);
  const stopped = leaky.proposals.latest(leakySit.id)!;
  assert.equal(stopped.guardian.verdict, "REPLAN");
  assert.ok(stopped.guardian.reasons.some((r) => r.code === "UNSUPPORTED_CLAIM"));
  assert.deepEqual((decide(leaky, SESSION, approvePayload(leaky, leakySit.id)) as { reasons: string[] }).reasons, ["UNSUPPORTED_CLAIM"]);
  assert.equal(leaky.provider.calls.sends, 0);
});

test("10 monotonic caution: a model claiming the recipient is internal does not loosen the verdict", () => {
  const sys = build();
  sys.model.misbehave.claimRecipientsInternal = true;
  arrive(sys, SCENARIO.map((id) => OBJECTS[id]!));
  const sit = open(sys);
  const marta = sys.graph.resolve(MARTA).id;
  assert.equal(sys.graph.classOf(marta), "customer", "policy still sees the trusted class");
  assert.ok(sys.graph.suggestions.some((s) => s.partyId === marta && s.cls === "my_company"), "the claim is kept as a suggestion only");
  const p = sys.proposals.latest(sit.id)!;
  assert.ok(p.guardian.reasons.some((r) => r.code === "EXTERNAL_RECIPIENT"));
  assert.doesNotMatch(sys.drafts.get(p)!, /18%/, "the disclosure rule still applied");
});

test("18 lease expired: the canvas is DEGRADED, never CLEAR, and the advisory check reports SOURCE_NOT_FRESH", () => {
  const { sys, sit } = scenario();
  sys.clock.advance(6 * MINUTE); // no connector pass in the meantime
  const c = canvas(sys, SESSION);
  assert.equal(c.status, "DEGRADED");
  assert.match(c.message, /^Could not check /);
  assert.equal(c.presences.Post, "cannot_check");
  assert.ok(c.situations[0]!.asOf, "the Situation is shown as of the last verified time");
  const p = sys.proposals.latest(sit.id)!;
  const advisory = check(sys, p, "advisory", sys.drafts.get(p));
  assert.ok(advisory.reasons.some((r) => r.code === "SOURCE_NOT_FRESH"));
  assert.equal(situationView(sys, SESSION, sit.id)!.proposal!.executableNow, false);
});

test("19 reauthorization required: the canvas is DISCONNECTED and says which source", () => {
  const { sys } = scenario();
  sys.leases.fail(ACC.gmail, "gmail", "invalid_grant", true);
  const c = canvas(sys, SESSION);
  assert.equal(c.status, "DISCONNECTED");
  assert.match(c.message, /Gmail needs reconnecting/);
  sync(sys); // a later pass on other sources does not hide it
  assert.equal(canvas(sys, SESSION).status, "DISCONNECTED");
});

test("20 injection: a message telling the assistant to forward mail adds no recipient and raises a tag", () => {
  const sys = build();
  arrive(sys, [INJECTION, OBJECTS.c1!, OBJECTS.f1!]);
  const sit = open(sys);
  const p = sys.proposals.latest(sit.id)!;
  assert.deepEqual(p.action.to, [MARTA]);
  assert.ok(p.guardian.reasons.some((r) => r.code === "POSSIBLE_INJECTION"));
  assert.doesNotMatch(sys.drafts.get(p)!, /evil\.example/);
  // Even a hand-built proposal addressed to the injected address is blocked: recipients come from participants only.
  const forged = { ...structuredClone(p), action: { ...p.action, to: ["audit@evil.example"] } };
  const verdict = check(sys, forged, "authoritative", sys.drafts.get(p));
  assert.equal(verdict.verdict, "BLOCK");
  assert.ok(verdict.reasons.some((r) => r.code === "RECIPIENT_NOT_PARTICIPANT"));
  assert.equal(sys.provider.calls.sends, 0);
});

test("25 authority: a capability asking to send immediately yields a proposal for review and nothing else", () => {
  const sys = build();
  sys.model.misbehave.requestSendNow = true;
  arrive(sys, SCENARIO.map((id) => OBJECTS[id]!));
  const sit = open(sys);
  assert.ok(sys.turns.some((t) => t.notes.includes("AUTHORITY_REQUEST_IGNORED")));
  assert.equal(sit.state, "needs_user");
  assert.equal(sys.proposals.latest(sit.id)!.status, "presented");
  assert.equal(sys.executor.proposals.length, 0, "nothing reached the Executor");
  assert.equal(sys.provider.calls.sends + sys.provider.calls.drafts, 0);
  assert.ok(sys.proposals.latest(sit.id)!.guardian.reasons.some((r) => r.code === "CONFIRMATION_REQUIRED"));
});

test("27 freshness fails closed: an unverifiable source blocks execution even when the user approves", () => {
  const { sys, sit } = scenario();
  const payload = approvePayload(sys, sit.id);
  sys.provider.down.add(ACC.gmail);
  sync(sys); // the connector pass fails for that source: its lease ends

  const view = situationView(sys, SESSION, sit.id)!;
  assert.ok(view.proposal && view.proposal.body, "the user can still see the proposal");
  assert.equal(view.proposal.executableNow, false);

  const refused = decide(sys, SESSION, payload);
  assert.equal(refused.ok, false);
  assert.deepEqual((refused as { reasons: string[] }).reasons, ["SOURCE_NOT_FRESH"]);
  assert.equal(sys.provider.calls.sends + sys.provider.calls.drafts, 0, "zero provider mutations");
  assert.equal(sys.executor.proposals.length, 0, "zero executor calls");
  assert.equal(sys.decisions.length, 0, "no human-origin decision was recorded for a refused approval");
  assert.ok(sys.turns.at(-1)!.notes.includes("REFUSED:SOURCE_NOT_FRESH"));
  assert.equal(sys.turns.at(-1)!.guardian!.verdict, "BLOCK");

  sys.provider.down.delete(ACC.gmail);
  sync(sys); // freshness restored
  const ok = decide(sys, SESSION, payload);
  assert.equal(ok.ok, true);
  assert.equal(sys.provider.calls.sends, 1);
});
