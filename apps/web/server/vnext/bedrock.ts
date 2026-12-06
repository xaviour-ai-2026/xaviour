/**
 * Bedrock backend for the vNext model router inside the application (the ingest's and the reply preparation's model).
 * Same client and discipline as the application's BedrockAdjudicationProvider (eu-west-1, inference-profile ids, SDK
 * retries off, the task role's credential chain) and as the shadow CLI's backend (vnext/src/shadow/bedrockBackend.ts),
 * which stays separate because vnext/ cannot resolve the SDK from the app's tsconfig. No key is read, printed or stored;
 * prompts and outputs are never logged. The small class is Haiku 4.5 when the account may invoke it (one probe per
 * process), otherwise Sonnet 4.6 (EU profile) serves both classes. XAV-62 (16 Nov 2026): Sonnet 4.6 replaced Sonnet 4.5 here,
 * keeping every call on the eu. profile, so processing stays inside the EU.
 */
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { MODEL_IDS, modelOverrideFor, type ModelBackend, type ModelCall, type ModelClass, type ModelResult } from "../../../../vnext/src/shadow/modelRouter.ts";

const REGION = "eu-west-1";

export class AppBedrockBackend implements ModelBackend {
  private readonly client: AnthropicBedrock;
  private small: string = MODEL_IDS.sonnet46;
  private readonly strong: string = MODEL_IDS.sonnet46;
  smallModelAvailable: boolean | null = null;
  constructor() { this.client = new AnthropicBedrock({ awsRegion: REGION, maxRetries: 0, timeout: 60_000 }); }

  modelIdFor(cls: ModelClass): string { return modelOverrideFor(cls) ?? (cls === "small" ? this.small : this.strong); }

  /** One minimal call to Haiku 4.5; a 403 means Sonnet 4.6 serves both classes. */
  async probe(): Promise<{ smallModelAvailable: boolean; detail: string }> {
    try {
      await this.complete({ modelClass: "small", purpose: "probe", system: "Reply with the single word OK.", user: "OK?", maxOutputTokens: 5 }, MODEL_IDS.haiku45);
      this.small = MODEL_IDS.haiku45; this.smallModelAvailable = true;
      return { smallModelAvailable: true, detail: "haiku-4-5 invoked" };
    } catch (e) {
      const err = e as { status?: number };
      this.smallModelAvailable = false; this.small = MODEL_IDS.sonnet46;
      const family = err.status === 403 ? "access_denied" : err.status === 429 ? "throttled" : err.status !== undefined ? `http_${err.status}` : "connection";
      return { smallModelAvailable: false, detail: `haiku-4-5 not usable (${family}); sonnet-4-6 serves both classes` };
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

/** One probe per process; null when Bedrock is unreachable (the caller then runs without a model). */
let probed: Promise<AppBedrockBackend | null> | null = null;
export function probedBackend(): Promise<AppBedrockBackend | null> {
  probed ??= (async () => {
    const backend = new AppBedrockBackend();
    const probe = await backend.probe();
    console.log(`[vnext] model probe: ${probe.detail}`);
    return backend;
  })().catch((err: unknown) => { console.error(`[vnext] model unavailable: ${err instanceof Error ? err.name : typeof err}`); probed = null; return null; });
  return probed;
}
