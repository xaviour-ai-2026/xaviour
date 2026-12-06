/**
 * Adjudicator — SHADOW-MODE AI second opinion on UNCERTAIN decisions.
 *
 * Flow per item:  bounded input → RunBudget.reserve() → ONE model call
 *   (30 s timeout, no tools, no retry layer in the SDK) → JSON schema
 *   validation → the SAME deterministic policy mapper (policy.ts) turns the
 *   model's semantic description into a destination → ledger record.
 * The model describes (senderType/sector/intent/lifecycle/risk); it never
 * chooses a Gmail operation. Understanding and action stay separate.
 *
 * What it can NEVER do: touch Gmail, touch pendingDecisions state, call the
 * model twice for one item except a single explicit transient retry, add to
 * its own work list, or spawn anything. The work list is precomputed and
 * finite (open UNCERTAIN Review items, capped at maxMessages). Any failure —
 * timeout, malformed output, budget trip — leaves the item in Review with the
 * failure noted; the deterministic decision stands.
 */
import { z } from "zod";
import { BudgetExceeded, DEFAULT_LIMITS, RunBudget, estimateCostUsd, estimateTokens, type RunLimits } from "./budget";
import type { PendingDecision } from "../pipeline/pendingDecisions";
import { recordAI, type AiRecord } from "../pipeline/ledger";
import { mapPolicy, type Destination } from "../pipeline/policy";
import type { SemanticView } from "../pipeline/semantics";
import type { MessageMetadata } from "../google/gmail";
import { languageDirective } from "../i18n/directive";
import type { Language } from "../../lib/i18n/locale";

// ── Provider seam ────────────────────────────────────────────────────────

/** Pseudonymized, bounded view of one item — the ONLY thing the model sees. */
export interface AdjudicationInput {
  lane: "safe_noise" | "reference";
  fromDomain: string;
  senderKind: "no-reply" | "mailbox";
  /** Subject with digit runs scrubbed. */
  subject: string;
  ageDays: number;
  unread: boolean;
  /** Deterministic reading so far (unknowns are what we want the model to fill). */
  deterministic: { senderType: string; sector: string; intent: string; relationship: string; lifecycle: string };
  supporting: string[];
  opposing: string[];
}

/** The model returns a DESCRIPTION in the shared vocabulary — never an action. */
export const VerdictSchema = z
  .object({
    senderType: z.enum(["person", "institution", "service", "bulk", "unknown"]),
    sector: z.enum(["finance", "government_legal", "health", "travel", "housing", "commerce", "technology", "general", "unknown"]),
    intent: z.enum(["conversation", "action_required", "transaction_record", "security_account", "marketing", "status_update", "unknown"]),
    risk: z.enum(["normal", "protected", "uncertain"]),
    confidence: z.number().int().min(0).max(100),
    reason: z.string().min(1).max(240),
  })
  .strict();
export type Verdict = z.infer<typeof VerdictSchema>;

export interface ProviderResult {
  /** Raw model text — the adjudicator parses + validates it, never trusts it. */
  text: string;
  usage: { inputTokens: number; outputTokens: number };
  modelId: string;
}

/** Thrown by a provider ONLY for 429 / 5xx / connection errors. Anything else is final. */
export class TransientProviderError extends Error {
  readonly transient = true as const;
}

/** A single-shot model call. No tools, no state, no retries inside. */
export interface AdjudicationProvider {
  readonly modelId: string;
  judge(input: AdjudicationInput, opts: { signal: AbortSignal; maxOutputTokens: number }): Promise<ProviderResult>;
  /**
   * Generic single-shot completion for OTHER bounded jobs (drafting) — same
   * client, same "no tools / no thinking / SDK retries off" discipline. The
   * caller owns the system prompt, the schema and the budget gate.
   */
  complete?(system: string, user: string, opts: { signal: AbortSignal; maxOutputTokens: number }): Promise<ProviderResult>;
}

// ── Run orchestration ────────────────────────────────────────────────────

export type ItemOutcome = "ok" | "retried_ok" | "budget" | "timeout" | "malformed" | "error" | "run_timeout";

export interface ItemReport {
  messageId: string;
  outcome: ItemOutcome;
  calls: number;
  latencyMs: number;
  verdict?: Verdict;
  /** Where the deterministic policy mapper puts the model's description. */
  aiDestination?: Destination;
  /** Legacy summary of aiDestination vs the proposed lane: file / keep_inbox / unsure. */
  recommendation?: "file" | "keep_inbox" | "unsure";
  agreesWithDeterministic?: boolean;
  /** Summed over every call made for this item (incl. a retry). */
  usage: { inputTokens: number; outputTokens: number };
  note?: string;
}

export interface RunReport {
  runId: string;
  modelId: string;
  considered: number;
  skippedBeyondCap: number;
  items: ItemReport[];
  budget: ReturnType<RunBudget["snapshot"]>;
  limits: RunLimits;
}

export interface RunOptions {
  provider: AdjudicationProvider;
  /** Precomputed, finite. The run never adds to it. */
  items: PendingDecision[];
  limits?: Partial<RunLimits>;
  /** Ledger sink — injectable so tests never touch disk. */
  record?: (messageId: string, action: string, ai: AiRecord) => void;
  now?: () => number;
}

const SYSTEM_PROMPT = `You describe ONE email for an inbox assistant; a deterministic policy decides what happens — you never choose an action and have no tools. Timing (age/lifecycle) and relationship are already known and are NOT yours to judge. Given pseudonymized facts, answer with JSON only: {"senderType":"person|institution|service|bulk|unknown","sector":"finance|government_legal|health|travel|housing|commerce|technology|general|unknown","intent":"conversation|action_required|transaction_record|security_account|marketing|status_update|unknown","risk":"normal|protected|uncertain","confidence":0-100,"reason":"<one sentence>"}. Meanings: transaction_record = a settled receipt/payment/order record; marketing = bulk promotional/event/product-announcement mail; status_update = product/account/policy/shipping/incident notices; action_required = something a person must do (payment, deadline, cancellation window); security_account = codes, sign-in alerts, password/passkey/identity events; conversation = a person writing to a person. risk: protected for finance/government/health/travel/housing institutions, account-security mail, or active human threads; uncertain when identity or purpose is unclear. When in doubt prefer risk=uncertain over normal.`;
export const ADJUDICATOR_SYSTEM_PROMPT = SYSTEM_PROMPT;

/** Adjudication prompt with the allow-listed language line: only the free-text "reason" is localised. */
export function adjudicatorSystemPrompt(language: Language): string {
  return `${SYSTEM_PROMPT}\n${languageDirective(language)} JSON keys and enum values stay exactly as specified above; only "reason" follows the language.`;
}

/** Build the bounded input. Sender name/email are dropped; only the domain travels. */
export function toInput(p: PendingDecision, maxChars: number, now = Date.now): AdjudicationInput {
  const scrub = (s: string) => s.replace(/\d{4,}/g, "[NUM]");
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const sig = (w: 1 | -1) => p.decision.signals.filter((s) => s.weight === w).map((s) => clip(scrub(s.detail), 120)).slice(0, 8);
  const v = p.decision.semantic;
  const input: AdjudicationInput = {
    lane: p.lane,
    fromDomain: p.fromEmail.split("@")[1] ?? "",
    senderKind: /^(no-?reply|noreply|donotreply|do-not-reply)/i.test(p.fromEmail) ? "no-reply" : "mailbox",
    subject: clip(scrub(p.subject), 200),
    ageDays: Math.max(0, Math.floor((now() - Date.parse(p.receivedAt)) / 864e5)),
    unread: p.meta?.unread ?? false,
    deterministic: { senderType: v?.senderType ?? "unknown", sector: v?.sector ?? "unknown", intent: v?.intent ?? "unknown", relationship: v?.relationship ?? "none", lifecycle: v?.lifecycle ?? "current" },
    supporting: sig(1),
    opposing: sig(-1),
  };
  // Structural cap: shrink lists until the payload fits the char budget.
  while (JSON.stringify(input).length > maxChars && (input.supporting.length > 1 || input.opposing.length > 1)) {
    if (input.supporting.length >= input.opposing.length) input.supporting.pop();
    else input.opposing.pop();
  }
  return input;
}

const actionFor = (lane: PendingDecision["lane"]) => (lane === "safe_noise" ? "quarantineSafeNoise" : "archiveReference");

/** Race a provider call against the per-call timeout and the run-level abort. */
async function callWithTimeout(provider: AdjudicationProvider, input: AdjudicationInput, budget: RunBudget): Promise<ProviderResult> {
  const ctl = new AbortController();
  const onRunAbort = () => ctl.abort(budget.signal.reason);
  budget.signal.addEventListener("abort", onRunAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(new Error("call timeout")), budget.limits.callTimeoutMs);
  try {
    return await Promise.race([
      provider.judge(input, { signal: ctl.signal, maxOutputTokens: budget.limits.maxOutputTokens }),
      new Promise<never>((_, reject) => ctl.signal.addEventListener("abort", () => reject(ctl.signal.reason ?? new Error("aborted")), { once: true })),
    ]);
  } finally {
    clearTimeout(timer);
    budget.signal.removeEventListener("abort", onRunAbort);
  }
}

/** One item: at most (1 + maxRetriesPerMessage) calls, each gated by the budget. */
async function adjudicateOne(p: PendingDecision, budget: RunBudget, provider: AdjudicationProvider, now: () => number): Promise<ItemReport> {
  const input = toInput(p, budget.limits.maxInputChars, now);
  const expectedIn = estimateTokens(JSON.stringify(input).length + SYSTEM_PROMPT.length);
  const started = now();
  let calls = 0;
  const usage = { inputTokens: 0, outputTokens: 0 };
  let retriesLeft = budget.limits.maxRetriesPerMessage; // a plain countdown, not a loop condition
  const maxCalls = budget.limits.maxCallsPerMessage + budget.limits.maxRetriesPerMessage;
  const done = (outcome: ItemOutcome, extra: Partial<ItemReport> = {}): ItemReport => ({ messageId: p.messageId, outcome, calls, latencyMs: now() - started, usage, ...extra });
  const trippedOutcome = (): ItemOutcome => (budget.snapshot().tripped?.startsWith("run timeout") ? "run_timeout" : "budget");

  for (;;) {
    if (calls >= maxCalls) return done("error", { note: "per-message call cap" });
    try {
      budget.reserve(expectedIn); // ← the pre-request gate; throws BudgetExceeded
    } catch (e) {
      return done(trippedOutcome(), { note: e instanceof BudgetExceeded ? e.reason : String(e) });
    }
    calls += 1;
    try {
      const res = await callWithTimeout(provider, input, budget);
      usage.inputTokens += res.usage.inputTokens;
      usage.outputTokens += res.usage.outputTokens;
      budget.settle(res.usage);
      const parsed = safeParse(res.text);
      if (!parsed.ok) return done("malformed", { note: parsed.error });
      // Same deterministic mapper as the engine: the model's DESCRIPTION → destination.
      const mapped = mapAiView(p, parsed.verdict);
      const recommendation: ItemReport["recommendation"] = mapped === p.lane ? "file" : parsed.verdict.risk === "uncertain" || parsed.verdict.intent === "unknown" ? "unsure" : "keep_inbox";
      return done(calls > 1 ? "retried_ok" : "ok", { verdict: parsed.verdict, aiDestination: mapped, recommendation, agreesWithDeterministic: mapped === p.lane });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof BudgetExceeded || budget.isTripped) return done(trippedOutcome(), { note: msg });
      if (msg === "call timeout") return done("timeout", { note: msg }); // timeouts are NOT retried
      if (e instanceof TransientProviderError && retriesLeft > 0) {
        retriesLeft -= 1;
        continue; // exactly one more pass; the per-message cap and the budget gate both still apply
      }
      return done("error", { note: msg });
    }
  }
}

/** Merge the model's description over the deterministic view (relationship stays deterministic — the model can't know it) and map it. */
export function mapAiView(p: PendingDecision, v: Verdict): Destination {
  const det = p.decision.semantic;
  const view: SemanticView = {
    senderType: v.senderType, sector: v.sector, intent: v.intent,
    // Lifecycle and relationship are deterministic facts (age, read state, Sent/thread history) — never the model's.
    lifecycle: det?.lifecycle ?? "current",
    relationship: det?.relationship ?? "none",
    // The model may only RAISE protection: an existing deterministic protection stands.
    risk: det?.risk === "protected" ? "protected" : v.risk,
    ageDays: det?.ageDays ?? Math.max(0, Math.floor((Date.now() - Date.parse(p.receivedAt)) / 864e5)),
    evidence: [...(det?.evidence ?? []), `ai: ${v.reason}`],
    protectedBy: det?.protectedBy ?? (v.risk === "protected" ? `ai:${v.sector}` : undefined),
    actionableReason: det?.actionableReason ?? (v.intent === "action_required" ? "ai: action required" : undefined),
  };
  const meta: MessageMetadata = {
    id: p.messageId, threadId: p.threadId, fromName: p.meta?.fromName ?? p.sender, fromEmail: p.fromEmail, subject: p.subject, receivedAt: p.receivedAt,
    inInbox: true, unread: p.meta?.unread ?? false, sentByMe: false, hasListUnsubscribe: p.meta?.hasListUnsubscribe ?? false, isFromNoReply: p.meta?.isFromNoReply ?? false, labelIds: p.meta?.labelIds ?? [],
  };
  const senderCount = Number(/(\d+) mails from/.exec(p.decision.signals.map((s) => s.detail).join(" "))?.[1] ?? 0);
  return mapPolicy(meta, view, p.lane, { senderCount }, p.decision.userRule).destination;
}

function safeParse(text: string): { ok: true; verdict: Verdict } | { ok: false; error: string } {
  try {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end < 0) return { ok: false, error: "no JSON object in output" };
    const r = VerdictSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return r.success ? { ok: true, verdict: r.data } : { ok: false, error: r.error.issues.map((i) => i.message).join("; ") };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "parse error" };
  }
}

/**
 * Run adjudication over a precomputed list. Bounded, non-recursive, no
 * background continuation: when this promise resolves, nothing is running.
 */
export async function runAdjudication(opts: RunOptions): Promise<RunReport> {
  const limits: RunLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const now = opts.now ?? Date.now;
  const record = opts.record ?? recordAI;
  const runId = `ai-${now().toString(36)}`;
  const work = opts.items.slice(0, limits.maxMessages); // finite; frozen before any call
  const skippedBeyondCap = opts.items.length - work.length;
  const budget = new RunBudget(limits, opts.provider.modelId, now);
  const reports: ItemReport[] = new Array(work.length);

  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= work.length) return;
      const p = work[i]!;
      // Once tripped, remaining items are marked without any provider call.
      const r: ItemReport = budget.isTripped
        ? { messageId: p.messageId, outcome: budget.snapshot().tripped?.startsWith("run timeout") ? "run_timeout" : "budget", calls: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 }, note: budget.snapshot().tripped ?? "" }
        : await adjudicateOne(p, budget, opts.provider, now);
      reports[i] = r;
      record(p.messageId, actionFor(p.lane), {
        runId, modelId: opts.provider.modelId, at: new Date(now()).toISOString(), outcome: r.outcome, calls: r.calls, latencyMs: r.latencyMs,
        inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, estCostUsd: estimateCostUsd(opts.provider.modelId, r.usage.inputTokens, r.usage.outputTokens),
        recommendation: r.recommendation, confidence: r.verdict?.confidence, reason: r.verdict?.reason,
        semantic: r.verdict ? { senderType: r.verdict.senderType, sector: r.verdict.sector, intent: r.verdict.intent, lifecycle: p.decision.semantic?.lifecycle ?? "current", risk: r.verdict.risk } : undefined,
        aiDestination: r.aiDestination,
        deterministic: p.decision.confidence, agreesWithDeterministic: r.agreesWithDeterministic, note: r.note,
      });
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limits.concurrency, work.length)) }, worker));
  } finally {
    budget.close();
  }
  return { runId, modelId: opts.provider.modelId, considered: work.length, skippedBeyondCap, items: reports, budget: budget.snapshot(now), limits };
}

export { estimateCostUsd };
