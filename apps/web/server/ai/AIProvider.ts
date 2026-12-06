/**
 * AIProvider — the single seam every AI call goes through.
 * Input is ALWAYS pseudonymized (enforced by the pipeline). Two capabilities:
 *  - classify/answer: bulk understanding — rule engine today (no LLM cost).
 *  - adjudicator (optional): ONE bounded model call per UNCERTAIN item, in
 *    shadow mode, driven only by ai/adjudicator.ts behind RunBudget.
 * XAVIOUR_AI=rules (default) → RuleBasedAIProvider, no adjudicator.
 * XAVIOUR_AI=bedrock → same rule engine for classify/answer + Bedrock
 *   adjudicator. XAVIOUR_AI_MODEL picks the model (default sonnet5); the value
 *   must name a key in BEDROCK_MODELS, and the AWS account must have been
 *   granted access to it — otherwise the first call fails loudly, by design.
 */
import type { ClassifiedMessage, PseudonymizedMessage } from "../types";
import { RuleBasedAIProvider } from "./RuleBasedAIProvider";
import type { AdjudicationProvider } from "./adjudicator";
import { BEDROCK_MODELS, BedrockAdjudicationProvider, type BedrockModelKey } from "./BedrockAdjudicationProvider";

export interface AIProvider {
  /** Classify a batch of pseudonymized messages into product categories. */
  classify(messages: PseudonymizedMessage[]): Promise<ClassifiedMessage[]>;
  /** Answer a free-text question given a pseudonymized context summary. */
  answer(question: string, context: string): Promise<string>;
  /** Present only when a paid model is configured. Never called outside runAdjudication. */
  adjudicator?: AdjudicationProvider;
}

let instance: AIProvider | null = null;

export function getAIProvider(): AIProvider {
  if (!instance) {
    const source = process.env.XAVIOUR_AI ?? "rules";
    if (source === "rules") instance = new RuleBasedAIProvider();
    else if (source === "bedrock") {
      // Rules still do the bulk work; only the adjudicator is a paid model.
      // Sonnet 5 unless XAVIOUR_AI_MODEL=opus5 is set by hand (escalation) —
      // there is no code path that switches models on its own.
      const p = new RuleBasedAIProvider() as AIProvider;
      // Model choice is explicit config, never inferred: an unknown value is a
      // startup error rather than a silent downgrade to a different model.
      const key = (process.env.XAVIOUR_AI_MODEL ?? "sonnet5") as BedrockModelKey;
      if (!(key in BEDROCK_MODELS)) {
        throw new Error(`Unknown XAVIOUR_AI_MODEL "${key}" — expected one of: ${Object.keys(BEDROCK_MODELS).join(", ")}.`);
      }
      p.adjudicator = new BedrockAdjudicationProvider(key);
      instance = p;
    } else throw new Error(`Unknown AI source "${source}" — use "rules" or "bedrock".`);
  }
  return instance;
}
