/**
 * Direct Anthropic API backend for the Brief's reading (Brief wiring, phase 0, 15 Nov 2026).
 * Why it exists: AWS has not enabled Claude Sonnet 5.5 / Haiku 5.5 for the production account on Bedrock, and the
 * mailbox study (vnext/.local/eval/mailbox-2026-11-15/FINDINGS.md) showed no Bedrock-available model matches
 * Sonnet 5.5's restraint. The owner decided to use the Anthropic API directly for the owner-only shadow, and to
 * update the Terms and Privacy Policy before any external launch. Nothing here is switched on by default: the
 * Bedrock backend stays the application's backend until a later phase says otherwise.
 * Two classes for the two-stage cascade: "small" reads every non-bulk message (Haiku 5.5), "strong" re-reads the
 * ones that would be shown (Sonnet 5.5).
 * Plain fetch on purpose: the repository has no Anthropic SDK dependency besides the Bedrock one, and adding a
 * dependency needs the owner's explicit approval. Same discipline as the Bedrock backend: no retries here, a
 * 60-second limit, and the key is read from the process environment only, never printed, stored or logged.
 * Content rule unchanged: callers pass pseudonymized text; prompts and outputs are not stored.
 * Lives in src/brief, not src/shadow, on purpose: the shadow's boundary test forbids any non-GET request in that folder
 * (the shadow must never write to a mailbox). This file does send a POST, to the model API only, so it stays outside
 * the shadow and that guard is left exactly as it was.
 */
import type { ModelBackend, ModelCall, ModelClass, ModelResult } from "../shadow/modelRouter.ts";

export const ANTHROPIC_MODEL_IDS = { small: "claude-haiku-5-5", strong: "claude-sonnet-5-5" } as const;
const ENDPOINT = "https://api.anthropic.com/v1/messages";

/**
 * Extras the Bedrock path does not have. schema: the answer must be this JSON object (enforced by the API).
 * effort: how hard the model works; the study ran at "medium", and the API's own default is higher and slower.
 */
/** cacheSystem: true = the default 5-minute cache; "1h" = the one-hour cache (a write costs 2x input instead of 1.25x). */
export interface AnthropicCallOptions { schema?: Record<string, unknown>; cacheSystem?: boolean | "1h"; effort?: "low" | "medium" | "high" }
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class AnthropicBackend implements ModelBackend {
  private readonly key: string;
  private readonly doFetch: Fetch;
  /** fetchImpl is for tests; production uses the platform fetch. Throws at once if no key is present. */
  constructor(env: Record<string, string | undefined> = process.env, fetchImpl: Fetch = fetch as unknown as Fetch) {
    const key = env.ANTHROPIC_API_KEY;
    if (!key) throw new Error("ANTHROPIC_API_KEY is not set in this process");
    this.key = key; this.doFetch = fetchImpl;
  }

  modelIdFor(cls: ModelClass): string { return ANTHROPIC_MODEL_IDS[cls]; }

  /** The request body, separate so tests can check it without a network call. */
  buildBody(call: ModelCall, opts: AnthropicCallOptions = {}): Record<string, unknown> {
    return {
      model: this.modelIdFor(call.modelClass), max_tokens: call.maxOutputTokens,
      // The fixed instructions are marked cacheable so repeated reads of the same prompt are billed at the cached rate.
      system: [{ type: "text", text: call.system, ...(opts.cacheSystem ? { cache_control: { type: "ephemeral", ...(opts.cacheSystem === "1h" ? { ttl: "1h" } : {}) } } : {}) }],
      messages: [{ role: "user", content: call.user }],
      // No temperature, top_p or top_k: the current models reject or ignore sampling settings, and the study ran without them.
      // No "thinking" field either: the model decides for itself, as it did in the study.
      ...(opts.schema || opts.effort ? { output_config: { ...(opts.effort ? { effort: opts.effort } : {}), ...(opts.schema ? { format: { type: "json_schema", schema: opts.schema } } : {}) } } : {}),
    };
  }

  async complete(call: ModelCall, opts: AnthropicCallOptions = {}): Promise<ModelResult> {
    const started = Date.now();
    const res = await this.doFetch(ENDPOINT, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": this.key }, body: JSON.stringify(this.buildBody(call, opts)), signal: AbortSignal.timeout(60_000) });
    const r = (await res.json()) as { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }; stop_reason?: string; error?: { type?: string } };
    // Only the error family leaves this function: an API error body can quote the request, which is mail text.
    if (!res.ok) throw Object.assign(new Error(`anthropic api ${res.status} ${r.error?.type ?? "error"}`), { status: res.status });
    if (r.stop_reason === "refusal") throw new Error("model refused");
    if (r.stop_reason === "max_tokens") throw new Error("model answer cut off");
    const text = (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
    const u = r.usage ?? {};
    // The three input counts add up to the whole prompt; the cached parts are passed on so the caller can price them.
    const read = u.cache_read_input_tokens ?? 0, wrote = u.cache_creation_input_tokens ?? 0;
    return { text, inputTokens: (u.input_tokens ?? 0) + read + wrote, outputTokens: u.output_tokens ?? 0, latencyMs: Date.now() - started, modelId: this.modelIdFor(call.modelClass), ...(read ? { cacheReadTokens: read } : {}), ...(wrote ? { cacheWriteTokens: wrote } : {}) };
  }
}
