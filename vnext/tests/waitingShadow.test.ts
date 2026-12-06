/**
 * Waiting by silence, measured in the shadow (phase 5): with no waiting cards nothing is counted, and the counter never
 * throws on an engine with mail but no reply times.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { measureWaiting } from "../src/brief/waitingShadow.ts";
import { arrive, build, SCENARIO, OBJECTS } from "./fixture.ts";

test("counts stay consistent on a real engine", () => {
  const sys = build();
  arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean));
  const c = measureWaiting(sys, new Map(), sys.clock.nowMs() + 10 * 86_400_000);
  assert.ok(c.waiting >= c.withUsual && c.waiting >= c.overdue + c.overdueWithoutUsual);
  assert.equal(c.withUsual, 0, "no reply times known: no usual");
});
