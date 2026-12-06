/**
 * DRAFTER — prepares a reply when Xaviour decides a thread needs one. READ-ONLY
 * with respect to Gmail: there is no send path here, in actions.ts, or anywhere
 * else; the UI's "Send reply" stays disabled until a confirmed-send layer exists.
 *
 * Discipline (mirrors adjudicator.ts): bounded pseudonymized context → its own
 * RunBudget (1 item, ≤2 calls, ~700 output tokens, ≤$0.10) → ONE model call via
 * the provider's generic `complete` (no tools, no thinking, SDK retries off) →
 * zod DraftSchema → re-identify PERSON_n tokens → ledger record. A revision is
 * the same call with the current draft + the instruction added; it never loops.
 * Separate schema/prompt from semantic adjudication on purpose.
 */
import { z } from "zod";
import { BudgetExceeded, DEFAULT_LIMITS, RunBudget, estimateTokens, type RunLimits } from "./budget";
import { TransientProviderError, type AdjudicationProvider, type ProviderResult } from "./adjudicator";
import type { DraftContext } from "./draftContext";
import { recordAI } from "../pipeline/ledger";
import { draftLanguageDirective, type DraftLanguage } from "../i18n/directive";
import type { Pseudonymizer } from "../pseudo/pseudonymizer";

/** What the UI needs — nothing more. */
export const DraftSchema = z
  .object({
    subject: z.string().max(160).nullable(),
    body: z.string().min(1).max(3000),
    intent: z.string().min(1).max(220),
  })
  .strict();
export type Draft = z.infer<typeof DraftSchema>;

/** Drafting-specific ceilings — stricter per call than adjudication, one item per run. */
export const DRAFT_LIMITS: RunLimits = {
  ...DEFAULT_LIMITS,
  maxMessages: 1,
  maxCallsPerMessage: 1,
  maxRetriesPerMessage: 1,
  maxCallsPerRun: 2,
  concurrency: 1,
  callTimeoutMs: 40_000,
  runTimeoutMs: 60_000,
  maxInputChars: 14_000,
  maxOutputTokens: 700,
  maxInputTokensPerRun: 9_000,
  maxOutputTokensPerRun: 1_500,
  maxCostUsdPerRun: 0.1,
};

export const DRAFT_SYSTEM_PROMPT = `You draft ONE email reply on behalf of the user ("ME"), in the user's own voice. You have no tools and take no actions; the user reviews and edits before anything is ever sent.
Rules:
- You are ME, the owner of this mailbox, and nobody else. "counterpart" is the person ME is writing TO. Every message in "thread" whose "from" is not "ME" was written by someone else, and "latest" was written TO ME by the counterpart. Never write as the counterpart, never speak for their company or team (no "we at …", no answering on their behalf), and never thank ME or address ME: the reply goes from ME to the counterpart.
- Write in the first person as ME, answering the LATEST inbound message, consistent with the thread and with ME's earlier replies and commitments. Never contradict them.
- Match ME's style from the Sent examples and the style sketch: similar length, warmth, greeting and sign-off and register (the reply language is set by the LANGUAGE line below). Do not copy example sentences verbatim; copy the manner.
- People appear as PERSON_n tokens and numbers as [NUM]; keep those tokens exactly where a real name or number belongs — never invent names, dates, amounts, links or facts that are not in the context. If something required is unknown, leave a short bracketed placeholder like [date].
- Do not mention Xaviour, AI, or that this was drafted. No preamble, no options, no markdown.
Answer with JSON only: {"subject": string|null (only if the thread has no subject or a new one is clearly needed), "body": string (the full reply, plain text, with line breaks), "intent": string (one sentence: what this reply is trying to accomplish)}.`;

export interface DraftRequest {
  context: DraftContext;
  /** Revision: the current draft body plus the user's instruction; the model edits rather than restarts. */
  revise?: { currentBody: string; instruction: string };
  /** Reply language: the conversation's language wins over the UI language unless the user asked (drafts.ts). */
  language?: DraftLanguage;
}

/** The system prompt for one draft: the fixed rules + one allow-listed language line. */
export function draftSystemPrompt(language: DraftLanguage = { ui: "en", conversation: null }): string {
  return `${DRAFT_SYSTEM_PROMPT}\n${draftLanguageDirective(language)}`;
}

export type DraftOutcome = "ok" | "retried_ok" | "budget" | "timeout" | "malformed" | "error" | "unavailable";

export interface DraftResult {
  outcome: DraftOutcome;
  draft?: Draft;
  calls: number;
  latencyMs: number;
  usage: { inputTokens: number; outputTokens: number };
  costUsd: number;
  modelId: string;
  note?: string;
}

function userMessage(req: DraftRequest): string {
  const base = { context: req.context };
  if (!req.revise) return JSON.stringify({ task: "draft_reply", ...base });
  return JSON.stringify({ task: "revise_reply", instruction: req.revise.instruction, currentDraft: req.revise.currentBody, ...base });
}

function safeParse(text: string): { ok: true; draft: Draft } | { ok: false; error: string } {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { ok: false, error: "no JSON object in model output" };
  try {
    const parsed = DraftSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? { ok: true, draft: parsed.data } : { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Internal reason code for a provider that cannot complete — logged and recorded, never rendered. */
const NO_COMPLETION_SEAM = "no_completion_seam";

async function callWithTimeout(provider: AdjudicationProvider, system: string, user: string, budget: RunBudget): Promise<ProviderResult> {
  if (!provider.complete) throw new Error(NO_COMPLETION_SEAM);
  const ctl = new AbortController();
  const onRunAbort = () => ctl.abort(budget.signal.reason);
  budget.signal.addEventListener("abort", onRunAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(new Error("call timeout")), budget.limits.callTimeoutMs);
  try {
    return await Promise.race([
      provider.complete(system, user, { signal: ctl.signal, maxOutputTokens: budget.limits.maxOutputTokens }),
      new Promise<never>((_, reject) => ctl.signal.addEventListener("abort", () => reject(ctl.signal.reason ?? new Error("aborted")), { once: true })),
    ]);
  } finally {
    clearTimeout(timer);
    budget.signal.removeEventListener("abort", onRunAbort);
  }
}

/**
 * One draft (or one revision): at most 1 + 1 transient retry, every call gated by
 * a fresh RunBudget. Tokens are re-identified before returning. Nothing is sent.
 */
export async function draftReply(req: DraftRequest, provider: AdjudicationProvider, pseudo: Pseudonymizer, opts: { messageId: string; limits?: Partial<RunLimits>; record?: typeof recordAI; now?: () => number } ): Promise<DraftResult> {
  const now = opts.now ?? Date.now;
  const limits: RunLimits = { ...DRAFT_LIMITS, ...opts.limits };
  const budget = new RunBudget(limits, provider.modelId, now);
  const user = userMessage(req).slice(0, limits.maxInputChars);
  const system = draftSystemPrompt(req.language);
  const expectedIn = estimateTokens(user.length + system.length);
  const started = now();
  let calls = 0;
  const usage = { inputTokens: 0, outputTokens: 0 };
  let retriesLeft = limits.maxRetriesPerMessage;
  const maxCalls = limits.maxCallsPerMessage + limits.maxRetriesPerMessage;
  const done = (outcome: DraftOutcome, extra: Partial<DraftResult> = {}): DraftResult => {
    budget.close();
    const res: DraftResult = { outcome, calls, latencyMs: now() - started, usage, costUsd: budget.snapshot().costUsd, modelId: provider.modelId, ...extra };
    // Ledger (record only): same AiRecord shape the adjudicator writes; drafting has no lane/destination.
    (opts.record ?? recordAI)(opts.messageId, req.revise ? `draft_revise_${now().toString(36)}` : "draft_reply", {
      runId: `draft-${started.toString(36)}`, modelId: provider.modelId, at: new Date(now()).toISOString(),
      outcome: outcome === "unavailable" ? "error" : outcome, calls, latencyMs: res.latencyMs,
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, estCostUsd: res.costUsd,
      deterministic: "actionable", // drafting only runs on threads the engine already judged reply-worthy
      note: res.note ?? res.draft?.intent,
    });
    return res;
  };
  if (!provider.complete) return done("unavailable", { note: NO_COMPLETION_SEAM });

  for (;;) {
    if (calls >= maxCalls) return done("error", { note: "per-draft call cap" });
    try { budget.reserve(expectedIn); } catch (e) { return done("budget", { note: e instanceof BudgetExceeded ? e.reason : String(e) }); }
    calls += 1;
    try {
      const res = await callWithTimeout(provider, system, user, budget);
      usage.inputTokens += res.usage.inputTokens; usage.outputTokens += res.usage.outputTokens;
      budget.settle(res.usage);
      const parsed = safeParse(res.text);
      if (!parsed.ok) return done("malformed", { note: parsed.error });
      const draft: Draft = { subject: parsed.draft.subject ? pseudo.reidentify(parsed.draft.subject) : null, body: pseudo.reidentify(parsed.draft.body), intent: pseudo.reidentify(parsed.draft.intent) };
      return done(calls > 1 ? "retried_ok" : "ok", { draft });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof BudgetExceeded || budget.isTripped) return done("budget", { note: msg });
      if (msg === "call timeout") return done("timeout", { note: msg });
      if (e instanceof TransientProviderError && retriesLeft > 0) { retriesLeft -= 1; continue; }
      return done("error", { note: msg });
    }
  }
}
