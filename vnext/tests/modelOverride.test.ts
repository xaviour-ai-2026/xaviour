/** The operator's per-class model switch: unset or unknown keys change nothing (production), a known key selects that id. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_IDS, modelOverrideFor } from "../src/shadow/modelRouter.ts";

test("model override: only a known MODEL_IDS key selects a model; unset and unknown leave the probe's choice", () => {
  assert.equal(modelOverrideFor("small", {}), null);
  assert.equal(modelOverrideFor("strong", {}), null);
  assert.equal(modelOverrideFor("small", { XAVIOUR_MODEL_SMALL: "haiku55" }), MODEL_IDS.haiku55);
  assert.equal(modelOverrideFor("strong", { XAVIOUR_MODEL_STRONG: "sonnet55" }), MODEL_IDS.sonnet55);
  assert.equal(modelOverrideFor("small", { XAVIOUR_MODEL_SMALL: "eu.anthropic.claude-haiku-5-5" }), null, "raw ids are not accepted: keys only");
  assert.equal(modelOverrideFor("small", { XAVIOUR_MODEL_STRONG: "sonnet55" }), null, "a strong override never leaks into small");
});
