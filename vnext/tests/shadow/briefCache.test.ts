/**
 * Prompt caching for the Brief reading (21 Nov 2026). The fixed instructions are a cacheable prefix; this checks that
 * the request asks for the right cache, that the cached part of the prompt is priced at its own rate (a read 0.05x, a
 * five-minute write 1.25x, a one-hour write 2x the input price on Sonnet 5.5), that each reading records what the
 * cache did, and that parallel readings start with one alone so the cache exists before the others ask for it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicBackend } from "../../src/brief/anthropicBackend.ts";
import { eachAtOnce } from "../../src/brief/backfill.ts";
import { briefCacheOf, briefCostUsd } from "../../../apps/web/server/vnext/briefShadow.ts";

const call = { modelClass: "strong" as const, purpose: "brief_reading", system: "fixed instructions", user: "an email", maxOutputTokens: 100 };
const answering = (usage: Record<string, number>) => async () => ({ ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "{}" }], usage, stop_reason: "end_turn" }) });

test("the request marks the instructions cacheable: five minutes by default, one hour when asked, nothing when off", () => {
  const b = new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, answering({}) as never);
  const sys = (o: object) => (b.buildBody(call, o) as { system: { cache_control?: unknown }[] }).system[0]!.cache_control;
  assert.deepEqual(sys({ cacheSystem: true }), { type: "ephemeral" });
  assert.deepEqual(sys({ cacheSystem: "1h" }), { type: "ephemeral", ttl: "1h" });
  assert.equal(sys({ cacheSystem: false }), undefined);
  assert.equal(sys({}), undefined);
});

test("the answer's cache figures are passed on, and the total input still counts the whole prompt", async () => {
  const hit = await new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, answering({ input_tokens: 700, cache_read_input_tokens: 3000, output_tokens: 200 }) as never).complete(call, { cacheSystem: true });
  assert.deepEqual([hit.inputTokens, hit.cacheReadTokens, hit.cacheWriteTokens, hit.outputTokens], [3700, 3000, undefined, 200]);
  const write = await new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, answering({ input_tokens: 700, cache_creation_input_tokens: 3000, output_tokens: 200 }) as never).complete(call, { cacheSystem: true });
  assert.deepEqual([write.inputTokens, write.cacheReadTokens, write.cacheWriteTokens], [3700, undefined, 3000]);
  const plain = await new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, answering({ input_tokens: 3700, output_tokens: 200 }) as never).complete(call);
  assert.deepEqual([plain.inputTokens, plain.cacheReadTokens, plain.cacheWriteTokens], [3700, undefined, undefined]);
});

test("cost: a cache hit is far cheaper, a write costs a premium, and no cache figures means the plain price", () => {
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  const base = { inputTokens: 3700, outputTokens: 200 };
  near(briefCostUsd(base, "5m", "anthropic"), 3700 * 2e-6 + 200 * 10e-6);                                             // 0.0094: as it was counted before
  near(briefCostUsd({ ...base, cacheReadTokens: 3000 }, "5m", "anthropic"), (700 + 3000 * 0.05) * 2e-6 + 200 * 10e-6);   // 0.0037
  near(briefCostUsd({ ...base, cacheWriteTokens: 3000 }, "5m", "anthropic"), (700 + 3000 * 1.25) * 2e-6 + 200 * 10e-6);  // 0.0109
  near(briefCostUsd({ ...base, cacheWriteTokens: 3000 }, "1h", "anthropic"), (700 + 3000 * 2) * 2e-6 + 200 * 10e-6);     // 0.0154
  assert.ok(briefCostUsd({ ...base, cacheReadTokens: 3000 }, "5m", "anthropic") < 0.4 * briefCostUsd(base, "5m", "anthropic"), "a hit is under 40 % of the plain price here");
  near(briefCostUsd({ inputTokens: 100, outputTokens: 0, cacheReadTokens: 500 }, "5m", "anthropic"), 500 * 0.05 * 2e-6);  // odd figures never go negative
  // Bedrock's EU profile is priced 10 % above the Anthropic API (2.2 / 11 per million), and it is the default.
  near(briefCostUsd(base, "5m", "bedrock"), 3700 * 2.2e-6 + 200 * 11e-6);
  near(briefCostUsd({ ...base, cacheReadTokens: 3000 }, "5m", "bedrock"), (700 + 3000 * 0.05) * 2.2e-6 + 200 * 11e-6);
});

test("the cache setting: 5m unless it says 1h or off", () => {
  assert.equal(briefCacheOf({}), "5m");
  assert.equal(briefCacheOf({ XAVIOUR_VNEXT_BRIEF_CACHE: "1h" }), "1h");
  assert.equal(briefCacheOf({ XAVIOUR_VNEXT_BRIEF_CACHE: "off" }), "off");
  assert.equal(briefCacheOf({ XAVIOUR_VNEXT_BRIEF_CACHE: "forever" }), "5m");
});

test("several at a time: the first reading runs alone (it writes the cache), then the rest in parallel", async () => {
  let now = 0; const peaks: number[] = [], seen: number[] = [];
  const work = async (n: number) => { now++; seen.push(n); peaks.push(now); await new Promise((ok) => setTimeout(ok, 5)); now--; };
  await eachAtOnce([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, () => false, work);
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(peaks[0], 1, "the first is alone");
  assert.equal(peaks[1], 1, "and has finished before the second starts");
  assert.equal(Math.max(...peaks), 4, "then four at once");
  now = 0; peaks.length = 0;
  await eachAtOnce([1, 2, 3], 1, () => false, work);
  assert.equal(Math.max(...peaks), 1, "one at a time is unchanged");
});
