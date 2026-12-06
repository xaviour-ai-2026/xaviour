/**
 * Brief closure measured in the shadow (phase 3): the mapping of the engine's reasons, the reading's two tiers, the
 * comparison buckets, and the strict shared-reference test. Nothing here changes what a user sees.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { briefClosureOf, compareClosure, emptyClosure, emptyDeadline, engineClosureOf, sharedReferenceWithEarlier } from "../src/brief/closureShadow.ts";

test("the engine's reasons map onto the three closure terms", () => {
  assert.equal(engineClosureOf("NOTICE_SUPERSEDED"), "silent");
  assert.equal(engineClosureOf("PAYMENT_VERIFIED_RECEIVED"), "silent");
  assert.equal(engineClosureOf("CONFIRM_NOTICE_SETTLED"), "ask");
  assert.equal(engineClosureOf("NOTICE_SETTLEMENT_HINTED"), "ask");
  assert.equal(engineClosureOf("NOTICE_ACTION"), "open");
});

test("only a firm yes closes anything, and only a shared reference closes it silently", () => {
  assert.equal(briefClosureOf("yes", true), "silent");
  assert.equal(briefClosureOf("yes", false), "ask");
  assert.equal(briefClosureOf("unclear", true), "open");
  assert.equal(briefClosureOf("no", true), "open");
});

test("the comparison names the false-closure risk separately", () => {
  assert.equal(compareClosure("open", "silent"), "brief_closes_engine_open");
  assert.equal(compareClosure("ask", "silent"), "brief_closes_engine_asks");
  assert.equal(compareClosure("open", "ask"), "brief_asks_engine_open");
  assert.equal(compareClosure("silent", "ask"), "engine_closes_brief_not");
  assert.equal(compareClosure("ask", "open"), "engine_asks_brief_open");
  assert.equal(compareClosure("ask", "ask"), "agree");
  assert.equal(emptyClosure().compared + emptyDeadline().fallbackAhead, 0);
});

test("a shared reference counts only to an EARLIER message from the SAME organisation", () => {
  const events: Record<string, { occurredAt: string; meta: { author: string } }> = {
    paid: { occurredAt: "2026-05-02T10:00:00Z", meta: { author: "billing@shop.example.com" } },
    failed: { occurredAt: "2026-05-01T10:00:00Z", meta: { author: "noreply@mail.shop.example.com" } },
    later: { occurredAt: "2026-05-03T10:00:00Z", meta: { author: "billing@shop.example.com" } },
    other: { occurredAt: "2026-05-01T09:00:00Z", meta: { author: "billing@another.example.org" } },
  };
  const sys = (relations: { kind: string; eventId: string }[]) => ({
    log: { get: (id: string) => { const e = events[id]; if (!e) throw new Error("unknown"); return e; } },
    evidence: new Map([["paid", [{ predicate: "read", relations }]]]),
  }) as never;
  assert.equal(sharedReferenceWithEarlier(sys([{ kind: "same_payment_reference", eventId: "failed" }]), "paid"), true);
  assert.equal(sharedReferenceWithEarlier(sys([{ kind: "same_reference", eventId: "later" }]), "paid"), false, "a later message cannot be what this settles");
  assert.equal(sharedReferenceWithEarlier(sys([{ kind: "same_reference", eventId: "other" }]), "paid"), false, "another organisation");
  assert.equal(sharedReferenceWithEarlier(sys([{ kind: "same_amount", eventId: "failed" }]), "paid"), false, "an amount alone is not a reference");
  assert.equal(sharedReferenceWithEarlier(sys([{ kind: "same_reference", eventId: "missing" }]), "paid"), false);
  assert.equal(sharedReferenceWithEarlier(sys([]), "nope"), false);
});
