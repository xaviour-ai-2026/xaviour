/**
 * Phase 6: a card's Brief view comes from its newest read message, with the owner's memory rules applied (and the floor).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { briefCardOf } from "../src/brief/briefCard.ts";
import { arrive, build, OBJECTS, SELF } from "./fixture.ts";

function sysWith(author: string, reading: Record<string, unknown> | null, rules: { id: string; senderDomain: string; kind: string }[] = []) {
  const sys = build();
  sys.graph.add(author, "org", [author], "automated", "deterministic");
  arrive(sys, [{ ...OBJECTS.m1!, objectId: "b1", containerId: "thb1", author, participants: [author, SELF], title: "Update your details", body: "unused", occurredAt: "2026-10-01T09:00:00.000Z" }]);
  const ev = sys.log.byObject("b1")!;
  if (reading) sys.brief = new Map([[ev.id, reading as never]]);
  sys.memoryRules = rules;
  return { sys, sitId: sys.correlator.situationOf(ev.id)! };
}
const nu = { tier: "needs_owner", kindOfThing: "identity_or_verification", stakes: "high", timelyKind: "none", timelyMoment: null, action: "respond_or_act", deadline: "2026-06-30", consequence: "service_or_access_loss", settles: "no" };

test("no reading, no Brief view: the page falls back to the engine", () => {
  const { sys, sitId } = sysWith("no-reply@example.com.mx", null);
  assert.equal(briefCardOf(sys, sitId), null);
});

test("the reading's codes come through; a memory rule moves the bank stream to worth knowing", () => {
  { const { sys, sitId } = sysWith("no-reply@example.com.mx", nu); const v = briefCardOf(sys, sitId)!; assert.deepEqual([v.tier, v.action, v.deadline, v.memory], ["needs_owner", "respond_or_act", "2026-06-30", null]); }
  { const { sys, sitId } = sysWith("no-reply@example.com.mx", nu, [{ id: "r1", senderDomain: "example.com.mx", kind: "any" }]); const v = briefCardOf(sys, sitId)!; assert.deepEqual([v.tier, v.readTier, v.memory], ["worth_knowing", "needs_owner", "moved"]); }
});

test("the floor holds a financial or legal consequence even when a rule matches", () => {
  const { sys, sitId } = sysWith("no-reply@taxoffice.example", { ...nu, kindOfThing: "statement_or_document", consequence: "financial_or_legal" }, [{ id: "r2", senderDomain: "taxoffice.example", kind: "any" }]);
  assert.deepEqual([briefCardOf(sys, sitId)!.tier, briefCardOf(sys, sitId)!.memory], ["needs_owner", "held_by_floor"]);
});
