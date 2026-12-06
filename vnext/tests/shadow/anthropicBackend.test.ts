/**
 * Direct Anthropic API backend (Brief wiring, phase 0): request shape, the two model classes, and error handling.
 * No network: a scripted fetch stands in for the API, so these tests cost nothing and never send mail text anywhere.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANTHROPIC_MODEL_IDS, AnthropicBackend } from "../../src/brief/anthropicBackend.ts";

const call = { modelClass: "small" as const, purpose: "read", system: "SYSTEM", user: "USER TEXT", maxOutputTokens: 100 };
const ok = (body: unknown) => async () => ({ ok: true, status: 200, json: async () => body });

test("refuses to start without a key, and never needs one in the request body", () => {
  assert.throws(() => new AnthropicBackend({}), /ANTHROPIC_API_KEY/);
  const b = new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, ok({}) as never);
  assert.ok(!JSON.stringify(b.buildBody(call)).includes('"k"'));
});

test("small is Haiku 5.5 and strong is Sonnet 5.5, with no sampling settings", () => {
  const b = new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, ok({}) as never);
  assert.equal(b.buildBody(call).model, ANTHROPIC_MODEL_IDS.small);
  const strong = b.buildBody({ ...call, modelClass: "strong", temperature: 0 });
  assert.equal(strong.model, "claude-sonnet-5-5");
  for (const k of ["temperature", "top_p", "top_k"]) assert.ok(!(k in strong));
});

test("an enforced answer format and a cacheable system prompt are added only when asked for", () => {
  const b = new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, ok({}) as never);
  assert.ok(!("output_config" in b.buildBody(call)));
  const body = b.buildBody(call, { schema: { type: "object" }, cacheSystem: true }) as { output_config: { format: { type: string } }; system: { cache_control?: unknown }[] };
  assert.equal(body.output_config.format.type, "json_schema");
  assert.deepEqual(body.system[0].cache_control, { type: "ephemeral" });
});

test("effort is sent when asked for, and thinking is never set", () => {
  const b = new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, ok({}) as never);
  const body = b.buildBody({ ...call, modelClass: "strong" }, { effort: "medium", schema: { type: "object" } }) as { output_config: { effort: string; format: unknown }; thinking?: unknown };
  assert.equal(body.output_config.effort, "medium");
  assert.ok(body.output_config.format && !("thinking" in body));
});

test("returns the text and counts cached input as input", async () => {
  const b = new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, ok({ content: [{ type: "text", text: "{}" }], usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, stop_reason: "end_turn" }) as never);
  const r = await b.complete(call);
  assert.deepEqual([r.text, r.inputTokens, r.outputTokens, r.modelId], ["{}", 100, 5, "claude-haiku-5-5"]);
});

test("an API error carries only its status and family, never the response text", async () => {
  const b = new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, (async () => ({ ok: false, status: 429, json: async () => ({ error: { type: "rate_limit_error", message: "SECRET MAIL TEXT" } }) })) as never);
  await assert.rejects(() => b.complete(call), (e: Error & { status?: number }) => e.status === 429 && /rate_limit_error/.test(e.message) && !/SECRET/.test(e.message));
});

test("a refusal or a cut-off answer is an error, not an empty reading", async () => {
  for (const stop of ["refusal", "max_tokens"]) {
    const b = new AnthropicBackend({ ANTHROPIC_API_KEY: "k" }, ok({ content: [], stop_reason: stop }) as never);
    await assert.rejects(() => b.complete(call));
  }
});
