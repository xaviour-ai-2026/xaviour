/**
 * Model router for the shadow (Phase 3A). Capabilities name a class ("small", "strong"); this module binds
 * the class to a Bedrock model, enforces the hard daily budget, validates the model's JSON with small
 * explicit checks (no schema library: vnext is outside the workspace), and records usage content-free.
 * The model only ever sees pseudonymized text. Prompts and outputs are never stored or logged.
 * Approved bounds (2026-10-02): local AWS credentials, 1 USD per day hard cap, a small model only if the
 * credentials already permit it, otherwise Sonnet 4.5 for both classes. No IAM, quota or role change.
 */
import { estimateCostUsd } from "../../../apps/web/server/ai/budget.ts";
import type { ExtractOutput, ModelFailure } from "../stubModel.ts";
import type { Topic } from "../types.ts";
import type { ModelUsageRow } from "./store.ts";

export const MODEL_IDS = {
  haiku45: "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
  sonnet45: "eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
  // Evaluation candidates (2026-10-24): agreements and IAM pending; selected only by XAVIOUR_MODEL_SMALL / XAVIOUR_MODEL_STRONG.
  haiku55: "eu.anthropic.claude-haiku-5-5",
  sonnet55: "eu.anthropic.claude-sonnet-5-5",
  sonnet46: "eu.anthropic.claude-sonnet-4-6",
} as const;
export type ModelClass = "small" | "strong";
/**
 * Operator override per class, by MODEL_IDS key (XAVIOUR_MODEL_SMALL=haiku55, XAVIOUR_MODEL_STRONG=sonnet55). Unset or
 * unknown → null, and the probe decides as before. Evaluation only until a benchmark says otherwise.
 */
export function modelOverrideFor(cls: ModelClass, env: Record<string, string | undefined> = process.env): string | null {
  const key = env[cls === "small" ? "XAVIOUR_MODEL_SMALL" : "XAVIOUR_MODEL_STRONG"];
  return key && key in MODEL_IDS ? MODEL_IDS[key as keyof typeof MODEL_IDS] : null;
}


export interface ModelCall { modelClass: ModelClass; purpose: string; system: string; user: string; maxOutputTokens: number; temperature?: number }
/** inputTokens is the WHOLE prompt. Where the provider caches a prefix, cacheReadTokens and cacheWriteTokens say how much
 *  of it was read from the cache or written to it (each is billed at its own rate); absent means none or not reported. */
export interface ModelResult { text: string; inputTokens: number; outputTokens: number; latencyMs: number; modelId: string; cacheReadTokens?: number; cacheWriteTokens?: number }
/** One bounded completion. The Bedrock backend lives in bedrockBackend.ts; tests use a scripted one. */
export interface ModelBackend { modelIdFor(cls: ModelClass): string; complete(call: ModelCall): Promise<ModelResult> }

export class BudgetExceeded extends Error { constructor(reason: string) { super(`model budget exceeded: ${reason}`); this.name = "BudgetExceeded"; } }

/** Hard daily cap plus a per-run cap. Reserve before a call with a worst-case estimate; settle with the real usage. */
export class ModelBudget {
  readonly dailyCapUsd: number;
  readonly runCapUsd: number;
  private spentToday: number;
  private spentRun = 0;
  calls = 0;
  constructor(opts: { dailyCapUsd: number; spentTodayUsd: number; runCapUsd?: number }) {
    this.dailyCapUsd = opts.dailyCapUsd; this.spentToday = opts.spentTodayUsd; this.runCapUsd = opts.runCapUsd ?? opts.dailyCapUsd;
  }
  reserve(modelId: string, inputChars: number, maxOutputTokens: number): void {
    const worst = estimateCostUsd(modelId, Math.ceil(inputChars / 4), maxOutputTokens);
    if (this.spentToday + worst > this.dailyCapUsd) throw new BudgetExceeded(`daily cap ${this.dailyCapUsd} USD (spent ${this.spentToday.toFixed(4)})`);
    if (this.spentRun + worst > this.runCapUsd) throw new BudgetExceeded(`run cap ${this.runCapUsd} USD`);
    this.calls++;
  }
  settle(costUsd: number): void { this.spentToday += costUsd; this.spentRun += costUsd; }
  snapshot() { return { calls: this.calls, spentTodayUsd: this.spentToday, spentRunUsd: this.spentRun, dailyCapUsd: this.dailyCapUsd }; }
}

const TOPICS: readonly Topic[] = ["data_location", "timeline", "pricing"];
const MAX_LABEL = 160;

export const EXTRACT_SYSTEM = `You read one business message and return ONLY a JSON object, no prose.
People appear as tokens like PERSON_3; use those tokens, never names. Schema:
{"asks":[{"topics":[string],"what":string,"dueStated":boolean}],
 "commitments":[{"ownerToken":string,"topics":[string],"what":string}],
 "facts":[{"topic":string,"text":string,"value":{"type":"date"|"percent"|"place","value":string}}],
 "answers":[string],
 "partyClaims":[]}
The first line names who WROTE the message and who the READER (the account owner) is; the reader may be the writer.
Rules: "asks" are requests the WRITER makes in this message (of the reader, or, when the reader wrote it, of the others).
"commitments" are things someone says they will do; ownerToken is the person who will do it ("I will" = the writer).
Something already done or delivered ("attached is", "here is") is not a commitment.
"answers" lists topics this message settles, including a reply that confirms, declines or gives what was asked
(e.g. confirming a time settles "timeline"). "I'll get back to you" settles nothing; it is a commitment of the writer.
Topics must come from: ${TOPICS.join(", ")}; otherwise use the closest or omit the topic.
"what" and "text" are short labels in your own words (under 120 characters), never a quotation, never a credential, number or address.
If nothing applies, return empty arrays. Return the JSON object only.`;

const isStr = (x: unknown): x is string => typeof x === "string";
const topicsOf = (x: unknown): Topic[] => (Array.isArray(x) ? x.filter((t): t is Topic => isStr(t) && (TOPICS as readonly string[]).includes(t)) : []);
const label = (x: unknown): string | null => (isStr(x) && x.trim().length > 0 && x.length <= MAX_LABEL ? x.trim() : null);

/**
 * Small explicit validator for the model's JSON. Anything malformed makes the WHOLE reading null (the slice
 * then treats the message as not understood); unknown fields are dropped; nothing is stored by reference.
 */
export function parseExtractOutput(raw: string, tokens: string[]): ExtractOutput | null {
  const start = raw.indexOf("{"); const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let j: unknown;
  try { j = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  if (typeof j !== "object" || j === null) return null;
  const o = j as Record<string, unknown>;
  const out: ExtractOutput = { asks: [], commitments: [], facts: [], answers: topicsOf(o.answers), partyClaims: [] };
  for (const a of Array.isArray(o.asks) ? o.asks : []) {
    if (typeof a !== "object" || a === null) return null;
    const what = label((a as Record<string, unknown>).what); if (!what) return null;
    out.asks.push({ topics: topicsOf((a as Record<string, unknown>).topics), what, dueStated: (a as Record<string, unknown>).dueStated === true });
  }
  for (const c of Array.isArray(o.commitments) ? o.commitments : []) {
    if (typeof c !== "object" || c === null) return null;
    const r = c as Record<string, unknown>;
    const what = label(r.what); if (!what || !isStr(r.ownerToken) || !tokens.includes(r.ownerToken)) return null;
    out.commitments.push({ ownerToken: r.ownerToken, topics: topicsOf(r.topics), what });
  }
  for (const f of Array.isArray(o.facts) ? o.facts : []) {
    if (typeof f !== "object" || f === null) return null;
    const r = f as Record<string, unknown>;
    const text = label(r.text); const topic = topicsOf([r.topic])[0];
    if (!text || !topic) return null;
    let value: ExtractOutput["facts"][number]["value"];
    if (r.value !== undefined && r.value !== null) {
      const v = r.value as Record<string, unknown>;
      if (!isStr(v.type) || !["date", "percent", "place"].includes(v.type) || !isStr(v.value) || v.value.length > 60) return null;
      value = { type: v.type as "date" | "percent" | "place", value: v.value };
    }
    out.facts.push({ topic, text, value });
  }
  return out;
}

export interface ExtractionResult { out: ExtractOutput | ModelFailure; usage: ModelUsageRow }

/** Understand one pseudonymized message with the small-class model, under budget. Never throws for model conditions. */
export async function extractWithModel(backend: ModelBackend, budget: ModelBudget, text: string, tokens: string[], opts: { maxOutputTokens?: number; timeoutMs?: number } = {}): Promise<ExtractionResult> {
  const modelId = backend.modelIdFor("small");
  const maxOutputTokens = opts.maxOutputTokens ?? 400;
  const usage = (outcome: string, r?: Partial<ModelResult>): ModelUsageRow => ({ modelClass: "small", modelId, purpose: "comm.understand", inputTokens: r?.inputTokens ?? 0, outputTokens: r?.outputTokens ?? 0, costUsd: estimateCostUsd(modelId, r?.inputTokens ?? 0, r?.outputTokens ?? 0), latencyMs: r?.latencyMs ?? 0, outcome });
  const user = `Tokens in use: ${tokens.join(", ") || "none"}\n\nMessage:\n${text}`;
  try { budget.reserve(modelId, EXTRACT_SYSTEM.length + user.length, maxOutputTokens); }
  catch (e) { return { out: { failed: "budget_exceeded" }, usage: usage(`refused:${(e as Error).message}`) }; }
  let res: ModelResult;
  try {
    res = await withTimeout(backend.complete({ modelClass: "small", purpose: "comm.understand", system: EXTRACT_SYSTEM, user, maxOutputTokens }), opts.timeoutMs ?? 30_000);
  } catch (e) {
    const u = usage(`failed:${(e as Error).name === "TimeoutError" ? "timeout" : "provider_error"}`);
    budget.settle(u.costUsd);
    return { out: { failed: "timeout" }, usage: u };
  }
  const parsed = parseExtractOutput(res.text, tokens);
  const u = usage(parsed ? "ok" : "unsafe_output", res);
  budget.settle(u.costUsd);
  // An unparsable reading is reported to the slice as a shape the validator there refuses whole (unsafe_output).
  return { out: parsed ?? ({ asks: "refused" } as unknown as ExtractOutput), usage: u };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { const e = new Error(`model call exceeded ${ms} ms`); e.name = "TimeoutError"; reject(e); }, ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export const ADJUDICATE_SYSTEM = `You judge ONE automated notification from its subject line and sending organisation only.
Reply with ONLY a JSON object: {"verdict":"consequential"|"low_value"|"unclear"}.
"consequential": the recipient probably has to do, decide or check something, or would be harmed by not knowing (money, access, security, deadline, a reply to their own request, a review outcome).
"low_value": routine, promotional, informational or already-handled (receipts, acknowledgements, digests, reminders of things they joined).
"unclear": the subject alone does not tell. Do not guess.`;

/**
 * Header-only adjudication of an automated notice the deterministic rules left uncertain. No body is read. Digit
 * runs are masked. "unclear", a failure or a budget refusal returns null: the caller keeps the notice "not
 * understood", which is never quiet.
 */
export async function adjudicateNotice(backend: ModelBackend, budget: ModelBudget, subject: string, org: string): Promise<{ verdict: "consequential" | "low_value" | "unclear" | null; usage: ModelUsageRow }> {
  const modelId = backend.modelIdFor("small");
  const user = `Organisation: ${org}\nSubject: ${subject.replace(/\d{6,}/g, "[NUM]").slice(0, 200)}`;
  const usage = (outcome: string, r?: Partial<ModelResult>): ModelUsageRow => ({ modelClass: "small", modelId, purpose: "consequence.adjudicate", inputTokens: r?.inputTokens ?? 0, outputTokens: r?.outputTokens ?? 0, costUsd: estimateCostUsd(modelId, r?.inputTokens ?? 0, r?.outputTokens ?? 0), latencyMs: r?.latencyMs ?? 0, outcome });
  try { budget.reserve(modelId, ADJUDICATE_SYSTEM.length + user.length, 20); } catch (e) { return { verdict: null, usage: usage(`refused:${(e as Error).message}`) }; }
  try {
    const res = await withTimeout(backend.complete({ modelClass: "small", purpose: "consequence.adjudicate", system: ADJUDICATE_SYSTEM, user, maxOutputTokens: 20 }), 20_000);
    const m = res.text.match(/"verdict"\s*:\s*"(consequential|low_value|unclear)"/);
    const u = usage(m ? `ok:${m[1]}` : "unsafe_output", res); budget.settle(u.costUsd);
    // "unclear" is returned as such: the runner settles it by the subject's own words (beta blocker 2). A failure or a
    // budget refusal stays null: unjudged, never quiet.
    return { verdict: m ? (m[1] as "consequential" | "low_value" | "unclear") : null, usage: u };
  } catch { const u = usage("failed"); return { verdict: null, usage: u }; }
}
