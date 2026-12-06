/**
 * shapeIntent — intent-first compose. Turns a stated intent
 * ("@Maya · tell her we're going with another customer but keep it warm")
 * into a real { subject, body } the user reviews and edits before anything is
 * sent. Pure text shaping: nothing here touches Gmail or the action engine.
 *
 * Two paths, one contract, and the caller is always told WHICH one ran:
 *  - "model": ONE bounded call through the EXISTING provider seam
 *    (AdjudicationProvider.complete), under the same discipline as
 *    ai/drafter.ts — its own RunBudget, a per-call timeout, zod-validated
 *    STRICT JSON, no tools, at most one explicit transient retry.
 *  - "structured": a deterministic recomposition of the user's OWN words,
 *    used when no model is configured (XAVIOUR_AI=rules) and whenever the
 *    model call refuses, times out, breaks the budget or returns junk.
 *
 * Neither path invents content: the model is told never to, and the structured
 * path can only delete meta-instructions, fix person, and add a greeting and a
 * sign-off. The model path can never throw out to the caller — a failure is a
 * fall-through, so compose always produces something honest.
 *
 * PRIVACY NOTE: unlike the inbox pipeline, the input here is the user's own
 * outbound composition (their words, their chosen recipients), not someone
 * else's mail, so it is not pseudonymized — there is nothing third-party to
 * protect and a tokenised name would break the greeting.
 */
import { z } from "zod";
import { BudgetExceeded, RunBudget, estimateTokens, type RunLimits } from "../ai/budget";
import { TransientProviderError, type AdjudicationProvider, type ProviderResult } from "../ai/adjudicator";
import { DRAFT_LIMITS } from "../ai/drafter";
import { getAIProvider } from "../ai/AIProvider";
import { languageDirective, requestedLanguage } from "../i18n/directive";
import { detectLanguage } from "../i18n/detect";
import { currentLanguage } from "../i18n/context";
import type { Language } from "../../lib/i18n/locale";

export type Tone = "neutral" | "warm" | "formal" | "direct" | "shorter";

export interface ShapeInput {
  /** What the user typed: content plus, usually, instructions about the email. */
  intent: string;
  /** Display names of the chosen recipients — used only for the greeting. */
  recipientNames: string[];
  senderName?: string;
  tone?: Tone;
  /** The draft currently on screen. Model path only (see structuredShape). */
  previous?: { subject: string; body: string };
  /** The user's Xaviour language; the email itself follows the intent's own language when it has one. */
  language?: Language;
}

export interface ShapeResult {
  subject: string;
  body: string;
  /** Honest provenance so the UI never implies a model wrote a fallback. */
  source: "model" | "structured";
}

export interface ShapeOptions {
  /** Injectable seam for tests; `null` forces the structured path. */
  provider?: AdjudicationProvider | null;
  now?: () => number;
  /** Told what the model call cost, so the caller can store it against the daily limits (spendGuard.ts). */
  onUsage?: (u: { modelId: string; inputTokens: number; outputTokens: number; costUsd: number; latencyMs: number }) => void | Promise<void>;
}

// ── Model path ───────────────────────────────────────────────────────────

/**
 * Compose ceilings, derived from the drafting ones. Tighter timeouts because a
 * person is watching the cursor blink, and a smaller cost ceiling because this
 * runs on every intent, not once per reply-worthy thread.
 */
export const SHAPE_LIMITS: RunLimits = {
  ...DRAFT_LIMITS,
  callTimeoutMs: 20_000,
  runTimeoutMs: 30_000,
  maxInputChars: 6_000,
  maxOutputTokens: 800,
  maxCostUsdPerRun: 0.05,
};

export const SHAPE_SYSTEM_PROMPT = `You turn a person's stated intent into ONE complete short email that they will read, edit and send themselves. You have no tools and take no actions.
Rules:
- Write the email the user is describing, in the first person, as if they wrote it. Preserve their meaning exactly — do not soften, extend or reinterpret it.
- NEVER invent facts, numbers, dates, prices, commitments, links or names that are not in the intent. If something needed is unknown, leave a short bracketed placeholder like [date].
- The user's meta-instructions ("tell her that", "let him know", "keep it warm") describe the email; they are not its content. Drop them.
- Open with a natural greeting to the named recipient and close with a natural sign-off, both in the requested tone.
- Plain text only: no markdown, no preamble, no alternatives, no mention of AI or that this was drafted.
Answer with JSON only: {"subject": string (short, at most 160 characters), "body": string (the full email, plain text, with line breaks)}.`;

/**
 * A new email is written in the language the user asked for, else the language they typed the
 * intent in, else their Xaviour language. Only the allow-listed directive reaches the prompt.
 */
export function shapeSystemPrompt(intent: string, ui: Language): string {
  const target = requestedLanguage(intent) ?? detectLanguage(intent).language ?? ui;
  return `${SHAPE_SYSTEM_PROMPT}\n${languageDirective(target)}`;
}

/** What the UI needs — nothing more; .strict() so extra keys are a rejection. */
const ShapedSchema = z
  .object({
    subject: z.string().min(1).max(160),
    body: z.string().min(1).max(3000),
  })
  .strict();

/** The whole payload the model sees: the intent, who it is for, and the tone. */
function userMessage(input: ShapeInput): string {
  return JSON.stringify({
    task: input.previous ? "reshape_email" : "shape_email",
    intent: input.intent,
    recipients: input.recipientNames,
    from: input.senderName,
    tone: input.tone ?? "neutral",
    currentDraft: input.previous,
  });
}

/** Never trust model text: find the JSON object, then validate it. */
function safeParse(text: string): { ok: true; value: z.infer<typeof ShapedSchema> } | { ok: false } {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { ok: false };
  try {
    const parsed = ShapedSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Race the provider call against the per-call timeout and the run deadline.
 * Same shape as drafter.ts's private helper — that one is not exported, so the
 * discipline is mirrored here rather than the file being edited.
 */
async function callWithTimeout(provider: AdjudicationProvider, system: string, user: string, budget: RunBudget): Promise<ProviderResult> {
  if (!provider.complete) throw new Error("provider has no completion seam");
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

/** One budgeted call (plus at most one transient retry). null = fall through. */
async function shapeWithModel(input: ShapeInput, provider: AdjudicationProvider, now: () => number, onUsage?: ShapeOptions["onUsage"]): Promise<ShapeResult | null> {
  const budget = new RunBudget(SHAPE_LIMITS, provider.modelId, now);
  const user = userMessage(input).slice(0, SHAPE_LIMITS.maxInputChars);
  const system = shapeSystemPrompt(input.intent, input.language ?? currentLanguage());
  const expectedIn = estimateTokens(user.length + system.length);
  const maxCalls = SHAPE_LIMITS.maxCallsPerMessage + SHAPE_LIMITS.maxRetriesPerMessage;
  let retriesLeft = SHAPE_LIMITS.maxRetriesPerMessage;
  let calls = 0;
  try {
    for (;;) {
      if (calls >= maxCalls) return null;
      try {
        budget.reserve(expectedIn); // pre-request gate; throws BudgetExceeded
      } catch {
        return null;
      }
      calls += 1;
      try {
        const res = await callWithTimeout(provider, system, user, budget);
        budget.settle(res.usage);
        const parsed = safeParse(res.text);
        // A refusal, a wrapped explanation or an over-long body all land here.
        return parsed.ok ? { subject: parsed.value.subject, body: parsed.value.body, source: "model" } : null;
      } catch (e) {
        if (e instanceof BudgetExceeded || budget.isTripped) return null;
        // Timeouts are not retried; only an explicit transient provider error is.
        if (e instanceof TransientProviderError && retriesLeft > 0) {
          retriesLeft -= 1;
          continue;
        }
        return null;
      }
    }
  } finally {
    budget.close();
    const s = budget.snapshot(now);
    if (onUsage && s.calls > 0) await Promise.resolve(onUsage({ modelId: provider.modelId, inputTokens: s.inputTokens, outputTokens: s.outputTokens, costUsd: s.costUsd, latencyMs: s.elapsedMs })).catch(() => {});
  }
}

// ── Structured path ──────────────────────────────────────────────────────

/** Leading "tell/let/ask <someone> (know) (that)" — the user talking ABOUT the email. */
const DIRECTIVE_WITH_OBJECT =
  /^\s*(?:(?:i(?:'d|\s+would)?\s+(?:want|wanted|need|needed|would\s+like)\s+to|can\s+you|could\s+you|please)\s+)?(?:tell|let|ask|inform|remind|say\s+to|write\s+to|email|message)\s+(?:her|him|them|[A-Za-z][\w'-]*)\s+(?:know\s+)?(?:that\s+)?/i;

/** Same meta layer with no named object: "I want to say that …". */
const DIRECTIVE_NO_OBJECT =
  /^\s*(?:i(?:'d|\s+would)?\s+(?:want|wanted|need|needed|would\s+like)\s+to\s+(?:say|write|mention|explain)|i(?:'m|\s+am)\s+(?:writing|emailing)\s+to\s+(?:say|explain|mention)|just\s+say)\s+(?:that\s+)?/i;

/**
 * Closed set of tone adjectives. Only a trailing "keep/make it <adj>" or
 * "in a <adj> tone" is removed — those are instructions about the email, and
 * tone arrives separately. Anything less clear-cut stays: deleting words the
 * user meant would be worse than an awkward sentence.
 */
const TONE_WORDS = "warm|friendly|short|shorter|brief|casual|formal|polite|professional|light|nice|kind|upbeat|positive";
const TRAILING_TONE_DIRECTIVE = new RegExp(`[\\s,;.—-]*(?:but\\s+|and\\s+)?(?:keep|make)\\s+it\\s+(?:${TONE_WORDS})\\b[\\s.!]*$`, "i");
const TRAILING_TONE_PHRASE = new RegExp(`[\\s,;.—-]*(?:in\\s+a\\s+(?:${TONE_WORDS})\\s+(?:tone|way)|keep\\s+the\\s+tone\\s+(?:${TONE_WORDS}))\\b[\\s.!]*$`, "i");

/**
 * Third person → second person. "their"/"his" are unambiguously possessive so
 * they map to "your"; "her" is both object and possessive and English gives no
 * cheap way to tell, so it maps to "you" (the commoner case after a directive
 * is stripped). Known limitation of this path — the model path has no such rule.
 */
const SECOND_PERSON: [RegExp, string][] = [
  [/\b(?:herself|himself|themselves)\b/gi, "yourself"],
  [/\b(?:hers|theirs)\b/gi, "yours"],
  [/\b(?:his|their)\b/gi, "your"],
  [/\b(?:she|he|they)\b/gi, "you"],
  [/\b(?:her|him|them)\b/gi, "you"],
];

/** Verb agreement left behind by the swap ("she is" → "you is" → "you are"). */
const AGREEMENT: [RegExp, string][] = [
  [/\byou\s+isn'?t\b/gi, "you aren't"],
  [/\byou\s+wasn'?t\b/gi, "you weren't"],
  [/\byou\s+hasn'?t\b/gi, "you haven't"],
  [/\byou\s+doesn'?t\b/gi, "you don't"],
  [/\byou\s+is\b/gi, "you are"],
  [/\byou\s+was\b/gi, "you were"],
  [/\byou\s+has\b/gi, "you have"],
  [/\byou\s+does\b/gi, "you do"],
];

/** Greeting is REBUILT from tone every time — never chained onto prior output. */
const GREETING: Record<Tone, (name: string) => string> = {
  neutral: (n) => `Hi ${n},`,
  warm: (n) => `Hi ${n},`,
  formal: (n) => `Dear ${n},`,
  direct: (n) => `${n} —`,
  shorter: (n) => `Hi ${n},`,
};

/** Sign-off, same rule. A missing sender name leaves the closing line alone. */
const CLOSER: Record<Tone, (sender: string) => string> = {
  neutral: (s) => (s ? `Best,\n${s}` : "Best,"),
  warm: (s) => `Thanks as always — talk soon.\n\n${s ? `Best,\n${s}` : "Best,"}`,
  formal: (s) => (s ? `Kind regards,\n${s}` : "Kind regards,"),
  direct: (s) => (s ? `Best,\n${s}` : "Best,"),
  shorter: (s) => (s ? `Best,\n${s}` : "Best,"),
};

/** Strip up to two stacked meta-directives ("please tell her I want to say …"). */
function stripMetaDirectives(text: string): string {
  let t = text;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = t.replace(DIRECTIVE_WITH_OBJECT, "").replace(DIRECTIVE_NO_OBJECT, "");
    if (next === t) break;
    t = next;
  }
  return t;
}

/** Capitalise the first letter of the text and of each following sentence. */
const capitaliseSentences = (t: string): string =>
  t.replace(/(^|[.!?]\s+|\n\s*)([a-z])/g, (_m: string, lead: string, ch: string) => lead + ch.toUpperCase());

/** A sentence without an end mark reads as truncated — give it one. */
const ensureTerminal = (t: string): string => (/[.!?]["')\]]?$/.test(t) ? t : `${t}.`);

/**
 * The user's words, made into sentences: handles and meta-instructions removed,
 * person fixed, punctuation and capitalisation repaired. Nothing is added.
 */
export function deriveCore(intent: string): string {
  const stripped = stripMetaDirectives(intent.replace(/(^|\s)@\S+/g, " "))
    .replace(TRAILING_TONE_DIRECTIVE, "")
    .replace(TRAILING_TONE_PHRASE, "")
    .trim();
  let t = stripped.replace(/\bi\b/g, "I");
  for (const [re, to] of SECOND_PERSON) t = t.replace(re, to);
  for (const [re, to] of AGREEMENT) t = t.replace(re, to);
  return t
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => capitaliseSentences(ensureTerminal(p)))
    .join("\n\n");
}

/** Subject = the leading clause, capped at 8 words so it stays scannable. */
export function deriveSubject(core: string): string {
  const lead = (core.split(/(?<=[.!?])\s/)[0] ?? core).replace(/[.!?]+$/, "").trim();
  const words = lead.split(/\s+/).filter(Boolean).slice(0, 8).join(" ");
  // Neutral placeholder when there is nothing to derive from — never a guess
  // at what the email is about.
  return (words ? capitaliseSentences(words) : "Quick note").slice(0, 160);
}

/** First name for the greeting; an address falls back to its local part. */
function firstName(raw: string): string {
  const n = raw.trim();
  const at = n.indexOf("@");
  const base = at > 0 ? n.slice(0, at) : n;
  const first = (at > 0 ? base.split(/[._-]+/) : base.split(/\s+/))[0] ?? "";
  return first.charAt(0).toUpperCase() + first.slice(1);
}

/** "Maya" · "Maya and Tom" · "there" when we were given nobody. */
function recipientLabel(names: string[]): string {
  const firsts = names.map(firstName).filter((n) => n.length > 0);
  if (firsts.length === 0) return "there";
  if (firsts.length === 1) return firsts[0]!;
  return `${firsts.slice(0, -1).join(", ")} and ${firsts[firsts.length - 1]!}`;
}

/**
 * Deterministic shaping. `previous` is deliberately ignored: the body is
 * rebuilt whole from intent + tone, which is exactly what makes re-toning
 * idempotent (formal twice == formal once, warm-then-formal == formal) instead
 * of regex-chaining a new greeting onto the last one.
 */
function structuredShape(input: ShapeInput): ShapeResult {
  const core = deriveCore(input.intent);
  const tone = input.tone ?? "neutral";
  // "shorter" keeps the first paragraph only — the ask, without the trimmings.
  const kept = tone === "shorter" ? (core.split(/\n{2,}/)[0] ?? core) : core;
  const greeting = GREETING[tone](recipientLabel(input.recipientNames));
  const closer = CLOSER[tone](input.senderName?.trim() ?? "");
  return {
    // Subject comes from the FULL core, so it does not move when tone does.
    subject: deriveSubject(core),
    body: kept ? `${greeting}\n\n${kept}\n\n${closer}` : `${greeting}\n\n${closer}`,
    source: "structured",
  };
}

// ── Entry point ──────────────────────────────────────────────────────────

/** The configured adjudicator, or null when none is (XAVIOUR_AI=rules) or config is broken. */
function configuredProvider(): AdjudicationProvider | null {
  try {
    return getAIProvider().adjudicator ?? null;
  } catch {
    return null;
  }
}

/**
 * Shape an intent into an email. Tries the model when one is configured and
 * falls back to the structured path on any failure, so this never rejects.
 */
export async function shapeIntent(input: ShapeInput, opts: ShapeOptions = {}): Promise<ShapeResult> {
  const provider = opts.provider !== undefined ? opts.provider : configuredProvider();
  if (provider?.complete) {
    const shaped = await shapeWithModel(input, provider, opts.now ?? Date.now, opts.onUsage).catch(() => null);
    if (shaped) return shaped;
  }
  return structuredShape(input);
}
