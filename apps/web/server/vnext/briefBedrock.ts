/**
 * Amazon Bedrock backend for the Brief's reading and Ask over Gmail (6 Dec 2026, XAV-102).
 * Why it exists: the direct Anthropic API key was rejected from 28 Nov 2026 and every Brief reading failed for eight
 * days. Claude Sonnet 5.5 is now available to the production account on Bedrock, so the managed service reads through
 * the task role's own AWS credentials instead: no separate key to expire, and processing stays in the EU (the "eu."
 * inference profile only routes between EU regions).
 * Same request as the Anthropic backend (vnext/src/brief/anthropicBackend.ts): Bedrock's InvokeModel accepts the same
 * `output_config` (effort + enforced JSON schema) and the same cacheable system block (checked against the live
 * account on 6 Dec 2026). Sonnet 5.5 rejects `temperature` and a forced tool choice; neither is sent.
 * Same discipline as the other Bedrock client (bedrock.ts): eu-west-1, SDK retries off, a 60-second limit, the
 * credential chain of the process (the task role in production, AWS_PROFILE locally). Nothing is logged or stored.
 * Lives in the app, not in vnext/src: vnext cannot resolve the Bedrock SDK from its own folder.
 */
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import type { ModelCall, ModelClass, ModelResult } from "../../../../vnext/src/shadow/modelRouter.ts";
import type { AnthropicCallOptions } from "../../../../vnext/src/brief/anthropicBackend.ts";

const REGION = "eu-west-1";
/** The EU inference profiles: requests stay inside the EU. "small" is unused by the Brief today and kept for the cascade. */
export const BEDROCK_BRIEF_MODEL_IDS = { small: "eu.anthropic.claude-haiku-5-5", strong: "eu.anthropic.claude-sonnet-5-5" } as const;

/**
 * The Bedrock client signs with AWS credentials only. Without this, the base SDK (0.116) also looks for a local
 * Anthropic profile (~/.config/anthropic) and, on a machine that has one, sends that sign-in instead of the AWS
 * signature: every call then fails before it reaches Bedrock (seen on the owner's Mac, 6 Dec 2026). The hook is the
 * SDK's own switch for "this client brings its own auth". A container has no such profile, so production is unaffected.
 */
class AwsOnlyBedrock extends AnthropicBedrock {
  protected _shouldResolveDefaultCredentials(): boolean { return false; }
}

/** The one call the backend makes; a test passes its own instead of the SDK. */
type Create = (body: Record<string, unknown>) => Promise<unknown>;

/** What the Brief and Ask need from a model client; both backends (Anthropic API and Bedrock) have this shape. */
export interface BriefBackend {
  modelIdFor(cls: ModelClass): string;
  complete(call: ModelCall, opts?: AnthropicCallOptions): Promise<ModelResult>;
}

export class BedrockBriefBackend implements BriefBackend {
  private readonly create: Create;
  constructor(create?: Create) {
    if (create) { this.create = create; return; }
    const client = new AwsOnlyBedrock({ awsRegion: REGION, maxRetries: 0, timeout: 60_000 });
    this.create = (body) => client.messages.create(body as never);
  }

  modelIdFor(cls: ModelClass): string { return BEDROCK_BRIEF_MODEL_IDS[cls]; }

  /** The request body, separate so tests can check it without a network call. Mirrors AnthropicBackend.buildBody. */
  buildBody(call: ModelCall, opts: AnthropicCallOptions = {}): Record<string, unknown> {
    return {
      model: this.modelIdFor(call.modelClass), max_tokens: call.maxOutputTokens,
      system: [{ type: "text", text: call.system, ...(opts.cacheSystem ? { cache_control: { type: "ephemeral", ...(opts.cacheSystem === "1h" ? { ttl: "1h" } : {}) } } : {}) }],
      messages: [{ role: "user", content: call.user }],
      // No temperature, top_p, top_k, tool_choice or "thinking": Sonnet 5.5 rejects or ignores them, and the study ran without.
      ...(opts.schema || opts.effort ? { output_config: { ...(opts.effort ? { effort: opts.effort } : {}), ...(opts.schema ? { format: { type: "json_schema", schema: opts.schema } } : {}) } } : {}),
    };
  }

  async complete(call: ModelCall, opts: AnthropicCallOptions = {}): Promise<ModelResult> {
    const started = Date.now();
    let res: unknown;
    try { res = await this.create(this.buildBody(call, opts)); }
    catch (e) {
      // Only the status and the error family leave this function: an API error message can quote the request, which is mail text.
      const err = e as { status?: unknown; error?: { error?: { type?: unknown }; type?: unknown }; name?: unknown };
      const status = typeof err?.status === "number" ? err.status : 0;
      const inner = err?.error?.error?.type ?? err?.error?.type;
      const kind = typeof inner === "string" && /^[a-z_]{1,40}$/.test(inner) ? inner : status ? "error" : "connection";
      throw Object.assign(new Error(`bedrock api ${status || 0} ${kind}`), { status: status || undefined });
    }
    const r = res as { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }; stop_reason?: string };
    if (r.stop_reason === "refusal") throw new Error("model refused");
    if (r.stop_reason === "max_tokens") throw new Error("model answer cut off");
    const text = (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
    const u = r.usage ?? {};
    // As with the Anthropic API, the three input counts add up to the whole prompt; the cached parts are priced apart.
    const read = u.cache_read_input_tokens ?? 0, wrote = u.cache_creation_input_tokens ?? 0;
    return { text, inputTokens: (u.input_tokens ?? 0) + read + wrote, outputTokens: u.output_tokens ?? 0, latencyMs: Date.now() - started, modelId: this.modelIdFor(call.modelClass), ...(read ? { cacheReadTokens: read } : {}), ...(wrote ? { cacheWriteTokens: wrote } : {}) };
  }
}
