/** fixedWindow: the limit holds inside a window, resets after it, and memory stays bounded; clientIp trusts only the ALB's entry. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { clientIp, fixedWindow } from "./rateLimit";

test("allows up to the limit, then refuses until the window passes", () => {
  const l = fixedWindow(3, 1000);
  assert.deepEqual([1, 2, 3, 4].map(() => l.allow("a", 0)), [true, true, true, false]);
  assert.equal(l.allow("b", 0), true, "keys are independent");
  assert.equal(l.allow("a", 999), false);
  assert.equal(l.allow("a", 1000), true, "a new window starts");
});

test("a flood of new keys resets the table instead of growing it", () => {
  const l = fixedWindow(1, 1000, 2);
  assert.equal(l.allow("x", 0), true); assert.equal(l.allow("y", 0), true);
  assert.equal(l.allow("z", 0), true, "table cleared at the cap");
  assert.equal(l.allow("x", 0), true, "x was forgotten with the reset");
});

test("clientIp takes the last X-Forwarded-For entry (the one the ALB appended)", () => {
  const r = (h?: string) => new Request("https://app.example/", h ? { headers: { "x-forwarded-for": h } } : {});
  assert.equal(clientIp(r("1.2.3.4, 10.0.0.9")), "10.0.0.9");
  assert.equal(clientIp(r("spoofed, 203.0.113.7")), "203.0.113.7");
  assert.equal(clientIp(r()), "unknown");
});
