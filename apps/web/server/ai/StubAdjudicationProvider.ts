/**
 * Scriptable fake provider — proves the circuit breaker WITHOUT any network
 * or cost. Behaviour is chosen per messageId; unknown ids answer "unsure".
 * Also records every call so tests can assert exact call counts and that
 * nothing outside the adjudicator was touched.
 */
import { TransientProviderError, type AdjudicationInput, type AdjudicationProvider, type ProviderResult } from "./adjudicator";

export type StubScript =
  | { kind: "ok"; recommendation?: "file" | "keep_inbox" | "unsure"; inputTokens?: number; outputTokens?: number }
  | { kind: "transient_then_ok"; failures: number }
  | { kind: "transient_always" }
  | { kind: "permanent_error" }
  | { kind: "hang" }
  | { kind: "malformed" }
  | { kind: "delay_ms"; ms: number };

export class StubAdjudicationProvider implements AdjudicationProvider {
  readonly modelId = "stub";
  readonly calls: { messageKey: string; input: AdjudicationInput; at: number }[] = [];
  private readonly failuresSeen = new Map<string, number>();

  private readonly scripts: Record<string, StubScript>;
  private readonly keyOf: (i: AdjudicationInput) => string;

  constructor(scripts: Record<string, StubScript> = {}, keyOf: (i: AdjudicationInput) => string = (i) => i.subject) {
    this.scripts = scripts;
    this.keyOf = keyOf;
  }

  async judge(input: AdjudicationInput, opts: { signal: AbortSignal; maxOutputTokens: number }): Promise<ProviderResult> {
    const k = this.keyOf(input);
    this.calls.push({ messageKey: k, input, at: Date.now() });
    const s: StubScript = this.scripts[k] ?? { kind: "ok" };
    // Legacy stub knobs map onto the semantic vocabulary: file → stale bulk marketing,
    // keep_inbox → current action_required, unsure → unknown/uncertain.
    const desc = (rec: "file" | "keep_inbox" | "unsure") =>
      rec === "file" ? { senderType: "bulk", sector: "commerce", intent: "marketing", risk: "normal" }
      : rec === "keep_inbox" ? { senderType: "service", sector: "technology", intent: "action_required", risk: "normal" }
      : { senderType: "unknown", sector: "unknown", intent: "unknown", risk: "uncertain" };
    const ok = (rec: "file" | "keep_inbox" | "unsure" = "unsure", inTok = 400, outTok = 40): ProviderResult => ({
      text: JSON.stringify({ ...desc(rec), confidence: 55, reason: "stub" }),
      usage: { inputTokens: inTok, outputTokens: Math.min(outTok, opts.maxOutputTokens) },
      modelId: this.modelId,
    });
    switch (s.kind) {
      case "ok":
        return ok(s.recommendation, s.inputTokens, s.outputTokens);
      case "transient_then_ok": {
        const n = (this.failuresSeen.get(k) ?? 0) + 1;
        this.failuresSeen.set(k, n);
        if (n <= s.failures) throw new TransientProviderError("429 throttled (stub)");
        return ok("file");
      }
      case "transient_always":
        throw new TransientProviderError("503 (stub)");
      case "permanent_error":
        throw new Error("400 invalid request (stub)");
      case "malformed":
        return { text: "Sure! I'd file it.", usage: { inputTokens: 300, outputTokens: 12 }, modelId: this.modelId };
      case "hang":
        return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true }));
      case "delay_ms":
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, s.ms);
          opts.signal.addEventListener("abort", () => { clearTimeout(t); reject(opts.signal.reason); }, { once: true });
        });
        return ok("file");
    }
  }
}
