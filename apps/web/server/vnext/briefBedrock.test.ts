/**
 * The Bedrock backend for the Brief and Ask (XAV-102). No network: the SDK call is replaced by a scripted one.
 * What must hold: the request is the one checked against the live account (EU profile, enforced schema, cacheable
 * prompt, none of the fields Sonnet 5.5 rejects), token counts are passed on for pricing, and an error never carries
 * the provider's message (it can quote the request, which is mail text).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BedrockBriefBackend } from "./briefBedrock";
import { briefBackendFor, briefProviderOf } from "./briefShadow";

const call = { modelClass: "strong" as const, purpose: "brief_reading", system: "SYSTEM", user: "USER", maxOutputTokens: 1500 };
const answering = (res: unknown) => { const seen: Record<string, unknown>[] = []; return { seen, create: async (body: Record<string, unknown>) => { seen.push(body); return res; } }; };

describe("Bedrock backend for the Brief and Ask", () => {
  it("sends the EU profile, the enforced schema and a cacheable prompt, and nothing Sonnet 5.5 rejects", async () => {
    const s = answering({ content: [{ type: "text", text: "{}" }], usage: { input_tokens: 5, output_tokens: 2 } });
    const b = new BedrockBriefBackend(s.create);
    await b.complete(call, { schema: { type: "object" }, cacheSystem: true, effort: "medium" });
    const body = s.seen[0] as any;
    assert.equal(body.model, "eu.anthropic.claude-sonnet-5-5");
    assert.deepEqual(body.output_config, { effort: "medium", format: { type: "json_schema", schema: { type: "object" } } });
    assert.deepEqual(body.system, [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }]);
    for (const k of ["temperature", "top_p", "top_k", "tool_choice", "tools", "thinking"]) assert.equal(k in body, false, k);
    assert.deepEqual((b.buildBody(call, { cacheSystem: "1h" }).system as any)[0].cache_control, { type: "ephemeral", ttl: "1h" });
    assert.equal("output_config" in b.buildBody(call), false);
    assert.equal("cache_control" in (b.buildBody(call).system as any)[0], false);
  });

  it("adds the cached parts into the input count and passes them on for pricing", async () => {
    const b = new BedrockBriefBackend(answering({ content: [{ type: "text", text: "ok" }, { type: "other" }], usage: { input_tokens: 129, output_tokens: 216, cache_read_input_tokens: 2700 } }).create);
    const r = await b.complete(call);
    assert.deepEqual({ text: r.text, in: r.inputTokens, out: r.outputTokens, read: r.cacheReadTokens, wrote: r.cacheWriteTokens, model: r.modelId }, { text: "ok", in: 2829, out: 216, read: 2700, wrote: undefined, model: "eu.anthropic.claude-sonnet-5-5" });
  });

  it("an error keeps only the status and the error family, never the provider's message", async () => {
    const fail = (e: unknown) => new BedrockBriefBackend(async () => { throw e; });
    const denied = Object.assign(new Error("User arn:aws:… is not authorized … PRIVATE MAIL TEXT"), { status: 403, error: { type: "error", error: { type: "permission_error" } } });
    await assert.rejects(fail(denied).complete(call), (e: any) => e.message === "bedrock api 403 permission_error" && e.status === 403);
    await assert.rejects(fail(Object.assign(new Error("x"), { status: 429 })).complete(call), /^Error: bedrock api 429 error$/);
    await assert.rejects(fail(new Error("socket hang up PRIVATE")).complete(call), /^Error: bedrock api 0 connection$/);
    await assert.rejects(fail(Object.assign(new Error("x"), { status: 400, error: { error: { type: "Has Spaces And Mail" } } })).complete(call), /^Error: bedrock api 400 error$/);
  });

  it("a refusal or a cut-off answer is a failure, as with the Anthropic API", async () => {
    for (const [stop, msg] of [["refusal", /model refused/], ["max_tokens", /model answer cut off/]] as const)
      await assert.rejects(new BedrockBriefBackend(answering({ content: [], stop_reason: stop }).create).complete(call), msg);
  });

  it("Bedrock is the default provider and needs no key; the Anthropic API is chosen by name and needs one", async () => {
    assert.equal(briefProviderOf({}), "bedrock");
    assert.equal(briefProviderOf({ XAVIOUR_VNEXT_BRIEF_PROVIDER: "anthropic" }), "anthropic");
    assert.equal(briefProviderOf({ XAVIOUR_VNEXT_BRIEF_PROVIDER: "openai" }), "bedrock");
    assert.equal(await briefBackendFor({ XAVIOUR_VNEXT_BRIEF_PROVIDER: "anthropic" }), null);   // no key, no backend
    assert.equal((await briefBackendFor({ XAVIOUR_VNEXT_BRIEF_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "k" }))?.modelIdFor("strong"), "claude-sonnet-5-5");
    assert.equal((await briefBackendFor({}))?.modelIdFor("strong"), "eu.anthropic.claude-sonnet-5-5");
  });
});
