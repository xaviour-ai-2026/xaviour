/**
 * The operator gate on unattended Tidy (tidyApi.ts continuousTidyAllowed): with XAVIOUR_CONTINUOUS_TIDY anything but
 * exactly "on", the runner returns before it reads any setting or mailbox, so no user's own switch can move mail.
 * Run: node --import ./scripts/register-ts.mjs --test server/pipeline/continuousTidyGate.test.ts
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { continuousTidyAllowed, runContinuousTidy } from "./tidyApi";

const user = { tenantId: "t-gate", userId: "u-gate", sessionId: "s" } as never;

describe("Continuous Tidy operator gate", () => {
  it("is closed unless the env says exactly on", () => {
    assert.equal(continuousTidyAllowed({}), false);
    assert.equal(continuousTidyAllowed({ XAVIOUR_CONTINUOUS_TIDY: "true" }), false);
    assert.equal(continuousTidyAllowed({ XAVIOUR_CONTINUOUS_TIDY: "on" }), true);
  });
  it("closed: the runner does nothing, before touching the user's settings or Gmail", async () => {
    delete process.env.XAVIOUR_CONTINUOUS_TIDY;
    const untouchable = new Proxy({}, { get: () => { throw new Error("read while the gate is closed"); } });
    assert.equal(await runContinuousTidy(user, untouchable as never, untouchable as never, ["m1"]), null);
  });
});
