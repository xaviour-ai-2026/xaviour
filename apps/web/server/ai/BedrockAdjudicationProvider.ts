/**
 * BedrockAdjudicationProvider — the ONLY place Xaviour talks to a paid model.
 * Amazon Bedrock (eu-west-1) via the package's Bedrock Runtime client
 * (`AnthropicBedrock` → bedrock-runtime InvokeModel, which accepts the `eu.`
 * cross-region inference-profile IDs), authenticated by the normal AWS SDK
 * credential chain (the operator's `aws login` session).
 * No keys are read, printed, or stored here.
 *
 * Deliberately dumb: one Messages call, no tools, no thinking (so the 300
 * output-token cap is the whole answer), JSON asked for in the prompt and
 * enforced by zod in adjudicator.ts (Bedrock InvokeModel rejects the
 * `output_config` field — verified 2026-08-15 — so no server-side schema),
 * SDK retries OFF (maxRetries 0) — the tested RunBudget in adjudicator.ts is
 * the only thing allowed to retry. Model choice is fixed at construction:
 * Sonnet 5 by default; Opus 5 exists ONLY as an explicit escalation target
 * chosen by a human, never selected automatically.
 */
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { currentLanguage } from "../i18n/context";
import { adjudicatorSystemPrompt, TransientProviderError, type AdjudicationInput, type AdjudicationProvider, type ProviderResult } from "./adjudicator";

/**
 * Bedrock model ids, as INFERENCE PROFILES (the `eu.` prefix).
 *
 * The profile form is not optional here: invoking the bare foundation-model id
 * in eu-west-1 returns 400 "Invocation ... with on-demand throughput isn't
 * supported. Retry your request with the ID or ARN of an inference profile".
 * Verified live against the owner's AWS account, eu-west-1 (2026-08-31).
 *
 * Access is per-account and must be granted in the Bedrock console before a
 * model can be invoked; a model can be listed ACTIVE and still 403. On
 * the owner's account the 4.5 family is granted and the 5 family is not yet.
 */
export const BEDROCK_MODELS = {
  sonnet5: "eu.anthropic.claude-sonnet-5",
  /** Escalation only — never picked by code. */
  opus5: "eu.anthropic.claude-opus-5",
  sonnet45: "eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
  opus45: "eu.anthropic.claude-opus-4-5-20251101-v1:0",
  haiku45: "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
  haiku55: "eu.anthropic.claude-haiku-5-5",
  sonnet55: "eu.anthropic.claude-sonnet-5-5",
  sonnet46: "eu.anthropic.claude-sonnet-4-6",
} as const;

/** True for the "model exists but this account may not invoke it" 403. */
export function isModelAccessDenied(e: unknown): boolean {
  const err = e as { status?: number; message?: string };
  return err?.status === 403 && /not available for this account/i.test(err.message ?? "");
}
export type BedrockModelKey = keyof typeof BEDROCK_MODELS;

const REGION = "eu-west-1";

type MessageParams = Parameters<AnthropicBedrock["messages"]["create"]>[0];

export class BedrockAdjudicationProvider implements AdjudicationProvider {
  readonly modelId: string;
  private readonly client: AnthropicBedrock;
  /** Surfaced by aiStatus so the endpoint in use is visible before any call. */
  readonly endpoint: string;

  constructor(model: BedrockModelKey = "sonnet5") {
    this.modelId = BEDROCK_MODELS[model];
    // Default AWS credential chain (env → profile → `aws login` cache); no keys handled here.
    this.client = new AnthropicBedrock({
      awsRegion: REGION,
      maxRetries: 0, // circuit breaker owns retries — no hidden retry layer
      timeout: 60_000, // outer bound only; RunBudget aborts at 30 s via the signal
    });
    this.endpoint = this.client.baseURL;
  }

  async judge(input: AdjudicationInput, opts: { signal: AbortSignal; maxOutputTokens: number }): Promise<ProviderResult> {
    // Language from the request scope (server/i18n/context.ts); background runs default to English.
    return this.complete(adjudicatorSystemPrompt(currentLanguage()), JSON.stringify(input), opts);
  }

  /** Generic bounded completion (drafting). Same client/discipline; the caller gates with a RunBudget. */
  async complete(system: string, user: string, opts: { signal: AbortSignal; maxOutputTokens: number }): Promise<ProviderResult> {
    const params: MessageParams = {
      model: this.modelId,
      max_tokens: opts.maxOutputTokens,
      system,
      messages: [{ role: "user", content: user }],
      // No tools. Thinking off so max_tokens bounds the visible answer exactly.
      // No output_config: Bedrock InvokeModel returns 400 "Extra inputs are not
      // permitted" for it; the zod VerdictSchema in adjudicator.ts is the gate.
      thinking: { type: "disabled" },
    };
    let res: Awaited<ReturnType<AnthropicBedrock["messages"]["create"]>>;
    try {
      res = await this.client.messages.create(params, { signal: opts.signal });
    } catch (e) {
      throw classify(e);
    }
    if ("stop_reason" in res && res.stop_reason === "refusal") throw new Error("model refused (safety classifier)");
    const text = "content" in res ? res.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("") : "";
    const usage = "usage" in res ? res.usage : { input_tokens: 0, output_tokens: 0 };
    return { text, usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens }, modelId: this.modelId };
  }
}

/** 429 / 5xx / connection errors are transient (ONE budget-gated retry); everything else is final. */
function classify(e: unknown): Error {
  const err = e as { status?: number; name?: string; message?: string };
  const status = typeof err.status === "number" ? err.status : undefined;
  const connection = err.name === "APIConnectionError" || err.name === "APIConnectionTimeoutError";
  if (status === 429 || (status !== undefined && status >= 500) || connection) return new TransientProviderError(`${err.name ?? "error"} ${status ?? ""}: ${err.message ?? ""}`.trim());
  // A 403 here is never transient and never a code bug: the AWS account has
  // not been granted access to this model. Say so precisely, with the fix.
  if (isModelAccessDenied(e)) {
    return new Error(
      `Bedrock model access not granted for this AWS account. Enable it in the Bedrock console ` +
        `(eu-west-1 → Model access → Anthropic), or set XAVIOUR_AI_MODEL to a model this account ` +
        `already has. Underlying: ${err.message ?? ""}`,
    );
  }
  return e instanceof Error ? e : new Error(String(e));
}
