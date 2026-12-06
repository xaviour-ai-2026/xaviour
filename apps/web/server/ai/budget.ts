/**
 * RunBudget — the cost/runaway circuit breaker for AI adjudication.
 * One instance per run, created OUTSIDE any loop and consulted BEFORE every
 * model request (`reserve`). It owns the only counters that matter:
 * calls, input/output tokens, estimated cost, wall-clock deadline.
 * If any ceiling would be crossed, `reserve` throws BudgetExceeded and the
 * caller sends the item back to Review — there is no path to "one more try".
 * The SDK retry layer is disabled elsewhere; retries are explicit here too.
 */

export interface RunLimits {
  /** Finite work list cap — items beyond this are never looked at. */
  maxMessages: number;
  /** Normal calls per message (1) — retries are counted separately. */
  maxCallsPerMessage: number;
  /** Explicit transient retries per message. */
  maxRetriesPerMessage: number;
  /** Absolute call ceiling for the run = messages × (calls + retries). */
  maxCallsPerRun: number;
  concurrency: number;
  callTimeoutMs: number;
  runTimeoutMs: number;
  /** Serialized prompt payload is hard-truncated to this many characters. */
  maxInputChars: number;
  maxOutputTokens: number;
  maxInputTokensPerRun: number;
  maxOutputTokensPerRun: number;
  maxCostUsdPerRun: number;
}

/** Locked defaults (owner, 2026-08-15). Change here, nowhere else. */
export const DEFAULT_LIMITS: RunLimits = {
  maxMessages: 20,
  maxCallsPerMessage: 1,
  maxRetriesPerMessage: 1,
  maxCallsPerRun: 20 * (1 + 1), // 40 = absolute worst case, every message retried once
  concurrency: 2,
  callTimeoutMs: 30_000,
  runTimeoutMs: 5 * 60_000,
  maxInputChars: 4_000, // ≈1,000–1,300 tokens
  maxOutputTokens: 300,
  maxInputTokensPerRun: 40_000,
  maxOutputTokensPerRun: 12_000,
  maxCostUsdPerRun: 0.5,
};

/**
 * USD per 1M tokens. Anthropic list rates; Bedrock's own eu-west-1 rate could
 * NOT be verified via the AWS Pricing API (it only indexes legacy Claude 2/3
 * models). Token ceilings are the real stop; this only feeds the estimate.
 */
export const PRICE_PER_MTOK: Record<string, { input: number; output: number }> = {
  "eu.anthropic.claude-sonnet-5": { input: 3, output: 15 },
  "eu.anthropic.claude-opus-5": { input: 5, output: 25 },
  "eu.anthropic.claude-haiku-4-5-20251001-v1:0": { input: 1.1, output: 5.5 }, // Geo rate (the pricing page lists Haiku 4.5 Global at $1/$5; Geo is +10 %)
  // 2026-10-24: production ran Sonnet 4.5 with NO row here, so every call was priced at the Opus fallback (~1.7× real) and
  // the daily/run caps tripped early. The `eu.` ids are Geo cross-region profiles: AWS bills those 10 % above the Global
  // rate. Rows below are the "Geo and In-region" column of aws.amazon.com/bedrock/pricing (Anthropic tab, read 2026-10-24).
  "eu.anthropic.claude-sonnet-4-5-20250929-v1:0": { input: 3.3, output: 16.5 },
  "eu.anthropic.claude-opus-4-5-20251101-v1:0": { input: 5.5, output: 27.5 },
  "eu.anthropic.claude-sonnet-4-6": { input: 3.3, output: 16.5 },
  "eu.anthropic.claude-haiku-5-5": { input: 0.11, output: 0.55 },   // prompts ≤ 100k tokens; the long-context tier is 5× (never reached here)
  "eu.anthropic.claude-sonnet-5-5": { input: 2.2, output: 11 },
  stub: { input: 3, output: 15 },
};

/** The most expensive known rate: what an unknown id is priced at, so a ceiling can only err safe. */
export const UNKNOWN_MODEL_PRICE = { input: 5, output: 25 } as const;
const warnedUnknown = new Set<string>();

export function estimateCostUsd(modelId: string, inputTokens: number, outputTokens: number): number {
  const p = PRICE_PER_MTOK[modelId];
  if (!p && !warnedUnknown.has(modelId)) {
    // Once per process per id: a missing row silently inflates every estimate and trips the caps early (td70 finding).
    warnedUnknown.add(modelId);
    console.warn(`[budget] no price row for model "${modelId}": priced at the Opus rate until PRICE_PER_MTOK names it`);
  }
  const r = p ?? UNKNOWN_MODEL_PRICE;
  return (inputTokens * r.input + outputTokens * r.output) / 1_000_000;
}

/** Rough pre-call estimate: 1 token ≈ 4 chars. Only used for the pre-request gate. */
export const estimateTokens = (chars: number): number => Math.ceil(chars / 4);

export class BudgetExceeded extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Budget exceeded: ${reason}`);
    this.name = "BudgetExceeded";
    this.reason = reason;
  }
}

export interface BudgetSnapshot {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  elapsedMs: number;
  tripped: string | null;
}

export class RunBudget {
  private calls = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private costUsd = 0;
  private tripped: string | null = null;
  private readonly startedAt: number;
  /** Aborts every in-flight request when the run deadline passes. */
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;

  readonly limits: RunLimits;
  readonly modelId: string;

  constructor(limits: RunLimits, modelId: string, now: () => number = Date.now) {
    this.limits = limits;
    this.modelId = modelId;
    this.startedAt = now();
    this.signal = this.controller.signal;
    this.timer = setTimeout(() => this.trip("run timeout"), limits.runTimeoutMs);
    // Don't keep the process alive just for the deadline timer.
    if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
  }

  /**
   * Pre-request gate. Throws if THIS request would cross any ceiling.
   * `expectedInputTokens` is a conservative estimate from the payload size;
   * output is assumed to hit `maxOutputTokens` (worst case) for the check.
   */
  reserve(expectedInputTokens: number): void {
    if (this.tripped) throw new BudgetExceeded(this.tripped);
    const L = this.limits;
    const worstCost = this.costUsd + estimateCostUsd(this.modelId, expectedInputTokens, L.maxOutputTokens);
    const breach =
      this.calls + 1 > L.maxCallsPerRun ? `call ceiling ${L.maxCallsPerRun}`
      : this.inputTokens + expectedInputTokens > L.maxInputTokensPerRun ? `input-token ceiling ${L.maxInputTokensPerRun}`
      : this.outputTokens + L.maxOutputTokens > L.maxOutputTokensPerRun ? `output-token ceiling ${L.maxOutputTokensPerRun}`
      : worstCost > L.maxCostUsdPerRun ? `cost ceiling $${L.maxCostUsdPerRun}`
      : null;
    if (breach) {
      this.trip(breach);
      throw new BudgetExceeded(breach);
    }
    this.calls += 1;
  }

  /** Record what a completed request actually consumed. */
  settle(usage: { inputTokens: number; outputTokens: number }): void {
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
    this.costUsd += estimateCostUsd(this.modelId, usage.inputTokens, usage.outputTokens);
    // Post-hoc check too: a response can't un-spend, but the NEXT reserve must fail.
    if (this.costUsd > this.limits.maxCostUsdPerRun) this.tripped ??= `cost ceiling $${this.limits.maxCostUsdPerRun} (settled)`;
  }

  /** Trip permanently and abort in-flight work. There is no un-trip. */
  private trip(reason: string): void {
    if (this.tripped) return;
    this.tripped = reason;
    this.controller.abort(new BudgetExceeded(reason));
  }

  get isTripped(): boolean {
    return this.tripped !== null;
  }

  snapshot(now: () => number = Date.now): BudgetSnapshot {
    return { calls: this.calls, inputTokens: this.inputTokens, outputTokens: this.outputTokens, costUsd: Number(this.costUsd.toFixed(6)), elapsedMs: now() - this.startedAt, tripped: this.tripped };
  }

  /** Release the deadline timer when the run ends. */
  close(): void {
    clearTimeout(this.timer);
  }
}
