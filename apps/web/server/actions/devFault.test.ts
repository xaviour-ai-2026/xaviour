/** The send-path fault switch can never fire in production, and fires only when named explicitly elsewhere. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { devFault } from "./devFault";

test("never fires under XAVIOUR_ENV=production, even when set", () => {
  assert.equal(devFault("send_outcome_lost", { XAVIOUR_ENV: "production", XAVIOUR_DEV_FAULT: "send_outcome_lost" }), false);
});

test("off unless named explicitly", () => {
  assert.equal(devFault("send_outcome_lost", {}), false);
  assert.equal(devFault("send_outcome_lost", { XAVIOUR_DEV_FAULT: "other" }), false);
  assert.equal(devFault("send_outcome_lost", { XAVIOUR_DEV_FAULT: "send_outcome_lost" }), true);
});

test("devScope is inert under XAVIOUR_ENV=production and off when unset", async () => {
  const { devScope } = await import("./devFault");
  assert.deepEqual(devScope({ XAVIOUR_ENV: "production", XAVIOUR_DEV_MAILBOX_SCOPE_LABEL: "X", XAVIOUR_DEV_ALLOWED_RECIPIENTS: "a@b.c" }), { label: null, recipients: null });
  assert.deepEqual(devScope({}), { label: null, recipients: null });
  const s = devScope({ XAVIOUR_DEV_MAILBOX_SCOPE_LABEL: "X", XAVIOUR_DEV_ALLOWED_RECIPIENTS: "A@b.c, d@e.f" });
  assert.equal(s.label, "X");
  assert.deepEqual([...s.recipients!], ["a@b.c", "d@e.f"]);
});
