/**
 * XAV-62 regression: the engine's Bedrock model (AppBedrockBackend) is Sonnet 4.6 on the EU inference profile for both
 * classes until a probe or an explicit override says otherwise, and that model has its own price row (never the Opus
 * fallback). No network: constructing the client makes no call.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { AppBedrockBackend } from "./bedrock";
import { PRICE_PER_MTOK } from "../ai/budget";
import { MODEL_IDS } from "../../../../vnext/src/shadow/modelRouter.ts";

describe("engine Bedrock model (XAV-62)", () => {
  it("defaults to Sonnet 4.6 on the eu. profile for both classes", () => {
    const saved = { s: process.env.XAVIOUR_MODEL_SMALL, t: process.env.XAVIOUR_MODEL_STRONG };
    delete process.env.XAVIOUR_MODEL_SMALL; delete process.env.XAVIOUR_MODEL_STRONG;
    try {
      const b = new AppBedrockBackend();
      assert.equal(b.modelIdFor("small"), "eu.anthropic.claude-sonnet-4-6");
      assert.equal(b.modelIdFor("strong"), "eu.anthropic.claude-sonnet-4-6");
      assert.ok(b.modelIdFor("strong").startsWith("eu."), "EU profile keeps processing inside the EU");
      assert.notEqual(b.modelIdFor("strong"), MODEL_IDS.sonnet45);
    } finally {
      if (saved.s !== undefined) process.env.XAVIOUR_MODEL_SMALL = saved.s;
      if (saved.t !== undefined) process.env.XAVIOUR_MODEL_STRONG = saved.t;
    }
  });
  it("Sonnet 4.6 has its own EU price row", () => {
    assert.deepEqual(PRICE_PER_MTOK[MODEL_IDS.sonnet46], { input: 3.3, output: 16.5 });
  });
});
