/**
 * Bedrock backend for the shadow's model router (Phase 3A). Same client and discipline as the application's
 * BedrockAdjudicationProvider (eu-west-1, inference-profile ids, SDK retries off, default AWS credential
 * chain) without importing it: that module pulls the whole adjudication pipeline behind it. The SDK is the
 * application's existing dependency, resolved by vnext/tools/hooks.ts. No key is read, printed or stored.
 * Small-model use is decided by a probe: if the credentials may invoke Haiku 4.5 it is the "small" class,
 * otherwise Sonnet 4.5 serves both classes and the fact is recorded in the report.
 */
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { MODEL_IDS, modelOverrideFor, type ModelBackend, type ModelCall, type ModelClass, type ModelResult } from "./modelRouter.ts";

const REGION = "eu-west-1";

export class BedrockBackend implements ModelBackend {
  private readonly client: AnthropicBedrock;
  private small: string = MODEL_IDS.sonnet45;
  private readonly strong: string = MODEL_IDS.sonnet45;
  /** Set by probe(): whether Haiku 4.5 could be invoked with the current credentials. */
  smallModelAvailable: boolean | null = null;
  constructor() { this.client = new AnthropicBedrock({ awsRegion: REGION, maxRetries: 0, timeout: 60_000 }); }

  modelIdFor(cls: ModelClass): string { return modelOverrideFor(cls) ?? (cls === "small" ? this.small : this.strong); }

  /** One minimal call to Haiku 4.5. A 403 "not available for this account" means Sonnet 4.5 serves both classes. */
  async probe(): Promise<{ smallModelAvailable: boolean; detail: string; usage: { inputTokens: number; outputTokens: number } }> {
    try {
      const r = await this.complete({ modelClass: "small", purpose: "probe", system: "Reply with the single word OK.", user: "OK?", maxOutputTokens: 5 }, MODEL_IDS.haiku45);
      this.small = MODEL_IDS.haiku45; this.smallModelAvailable = true;
      return { smallModelAvailable: true, detail: "haiku-4-5 invoked", usage: { inputTokens: r.inputTokens, outputTokens: r.outputTokens } };
    } catch (e) {
      const err = e as { status?: number; message?: string };
      this.smallModelAvailable = false; this.small = MODEL_IDS.sonnet45;
      const family = err.status === 403 ? "access_denied" : err.status === 429 ? "throttled" : err.status !== undefined ? `http_${err.status}` : "connection";
      return { smallModelAvailable: false, detail: `haiku-4-5 not usable (${family}); sonnet-4-5 serves both classes`, usage: { inputTokens: 0, outputTokens: 0 } };
    }
  }

  async complete(call: ModelCall, modelIdOverride?: string): Promise<ModelResult> {
    const modelId = modelIdOverride ?? this.modelIdFor(call.modelClass);
    const started = Date.now();
    const res = await this.client.messages.create({ model: modelId, max_tokens: call.maxOutputTokens, system: call.system, messages: [{ role: "user", content: call.user }], thinking: { type: "disabled" }, ...(call.temperature !== undefined ? { temperature: call.temperature } : {}) } as never);
    const r = res as { content?: { type: string; text?: string }[]; usage?: { input_tokens: number; output_tokens: number }; stop_reason?: string };
    if (r.stop_reason === "refusal") throw new Error("model refused");
    const text = (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
    return { text, inputTokens: r.usage?.input_tokens ?? 0, outputTokens: r.usage?.output_tokens ?? 0, latencyMs: Date.now() - started, modelId };
  }
}
