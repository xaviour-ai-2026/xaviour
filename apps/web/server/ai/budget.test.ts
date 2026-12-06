/**
 * Cost accounting (budget.ts): every model the app can route to has a price row; an unknown id is priced at the Opus
 * rate (never lower) and warned about once; the caps use those estimates. Regression for the td70 finding: Sonnet 4.5
 * in production had no row and was priced ~1.7× high, so the daily and per-run caps tripped early.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { BEDROCK_MODELS } from "./BedrockAdjudicationProvider";
import { PRICE_PER_MTOK, UNKNOWN_MODEL_PRICE, estimateCostUsd } from "./budget";
import { MODEL_IDS } from "../../../../vnext/src/shadow/modelRouter.ts";

describe("model cost accounting", () => {
  it("every routable model id has a price row (no silent Opus fallback in production)", () => {
    for (const id of [...Object.values(MODEL_IDS), ...Object.values(BEDROCK_MODELS)]) assert.ok(PRICE_PER_MTOK[id], `missing price row for ${id}`);
  });
  it("Sonnet 4.5 is priced at its own EU Geo rate, not the Opus fallback (the production bug)", () => {
    const sonnet = estimateCostUsd(MODEL_IDS.sonnet45, 1_000_000, 100_000);
    assert.equal(Number(sonnet.toFixed(6)), 4.95);
    assert.ok(sonnet < (1_000_000 * UNKNOWN_MODEL_PRICE.input + 100_000 * UNKNOWN_MODEL_PRICE.output) / 1_000_000);
  });
  it("an unknown id is priced at the highest known rate and warned about once per process", () => {
    const warned: string[] = [];
    const orig = console.warn; console.warn = (m: string) => { warned.push(String(m)); };
    try {
      assert.equal(estimateCostUsd("eu.anthropic.claude-unknown", 1_000_000, 0), UNKNOWN_MODEL_PRICE.input);
      estimateCostUsd("eu.anthropic.claude-unknown", 10, 10);
    } finally { console.warn = orig; }
    assert.equal(warned.length, 1);
    assert.match(warned[0]!, /no price row/);
  });
  it("the 5.5 rows are the official EU Geo rates read on 2026-10-24: Haiku 5.5 $0.11/$0.55, Sonnet 5.5 $2.20/$11", () => {
    assert.equal(Number(estimateCostUsd(MODEL_IDS.haiku55, 1_000_000, 1_000_000).toFixed(6)), 0.66);
    assert.equal(Number(estimateCostUsd(MODEL_IDS.sonnet55, 1_000_000, 1_000_000).toFixed(6)), 13.2);
    // What the switch buys: the small class costs a tenth, the strong class a third less, than today's Sonnet 4.5.
    assert.ok(estimateCostUsd(MODEL_IDS.haiku55, 1000, 200) < estimateCostUsd(MODEL_IDS.sonnet45, 1000, 200) / 25);
    assert.ok(estimateCostUsd(MODEL_IDS.sonnet55, 1000, 200) < estimateCostUsd(MODEL_IDS.sonnet45, 1000, 200) * 0.7);
  });
});
