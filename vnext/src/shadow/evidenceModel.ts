/**
 * Model reader for body evidence (Phase 3A-C). One small-class call per body, on the pseudonymized text only
 * (participants as PERSON_n, long digit runs masked). The model answers from closed lists and an ISO date; the
 * parser refuses anything else whole, so no text from the message can reach storage through this path. The prompt
 * and the answer are never stored or logged; usage is recorded content-free like every other model call.
 * Its answer is one of two independent readings: a claim is CONFIRMED only when the deterministic reader in
 * src/evidence.ts agrees (see combineEvidence).
 */
import { estimateCostUsd } from "../../../apps/web/server/ai/budget.ts";
import { PREDICATE_VALUES, type ModelEvidence } from "../evidence.ts";
import type { ModelBackend, ModelBudget, ModelResult } from "./modelRouter.ts";
import type { ModelUsageRow } from "./store.ts";

export const EVIDENCE_SYSTEM = `You read ONE message (an automated notice or an email) and report what it establishes. Reply with ONLY a JSON object.
People appear as tokens like PERSON_3. The reader of this mailbox (the account owner) is SELF_TOKEN. Long numbers appear as [NUM].
Use exactly these keys. Each value must come from its list, or be null when the message says nothing about it:
"next_move": who must act next on the matter this message is about: "user" (the reader must reply, provide, decide or do something), "other" (the sender or another party is working on it or will respond; nothing is needed from the reader now), "none" (the matter is closed or resolved), "unknown".
"payment_status": "failed" | "received" | "pending" | "refunded" | null (null when the message is not about a payment).
"action_required": "yes" (the reader must act, unconditionally) | "conditional" (only if something is true, e.g. "if this wasn't you") | "no" | "unknown".
"initiated_by_user": "claimed" (the message says the reader made, requested or approved this) | "unknown".
"deadline": the date by which something must happen or takes effect, as "YYYY-MM-DD", only when the message states a full date with its year; otherwise null.
"authored_by_reader": "likely" (SELF_TOKEN wrote or signed this message) | "unlikely" | "unknown".
Do not guess. Do not copy any text from the message. JSON only.`;

const KEYS = ["next_move", "payment_status", "action_required", "initiated_by_user", "deadline", "authored_by_reader"] as const;

/** Strict parse: every key present, every value from its list (or null), deadline an ISO day. Anything else: null. */
export function parseModelEvidence(raw: string): ModelEvidence | null {
  const start = raw.indexOf("{"); const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let j: unknown;
  try { j = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const out = {} as ModelEvidence;
  for (const k of KEYS) {
    const v = o[k];
    if (v === null || v === undefined) { out[k] = null; continue; }
    if (typeof v !== "string") return null;
    // A real calendar day in a plausible range: the field must not become a channel for arbitrary digits (review round 2).
    if (k === "deadline") { const y = Number(v.slice(0, 4)); if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v || y < 2020 || y > 2100) return null; out[k] = v; continue; }
    if (!(PREDICATE_VALUES[k] as readonly string[]).includes(v)) return null;
    out[k] = v;
  }
  return out;
}

export interface EvidenceReading { out: ModelEvidence | null; usage: ModelUsageRow }

/** One evidence reading under budget. Never throws for model conditions: a failure is simply "no model reading". */
export async function readEvidenceWithModel(backend: ModelBackend, budget: ModelBudget, subject: string, text: string, selfToken: string, opts: { timeoutMs?: number } = {}): Promise<EvidenceReading> {
  const modelId = backend.modelIdFor("small");
  const maxOutputTokens = 120;
  const system = EVIDENCE_SYSTEM.replaceAll("SELF_TOKEN", selfToken);
  const user = `Subject: ${subject.replace(/\d{6,}/g, "[NUM]").slice(0, 200)}\n\nMessage:\n${text}`;
  const usage = (outcome: string, r?: Partial<ModelResult>): ModelUsageRow => ({ modelClass: "small", modelId, purpose: "comm.evidence", inputTokens: r?.inputTokens ?? 0, outputTokens: r?.outputTokens ?? 0, costUsd: estimateCostUsd(modelId, r?.inputTokens ?? 0, r?.outputTokens ?? 0), latencyMs: r?.latencyMs ?? 0, outcome });
  try { budget.reserve(modelId, system.length + user.length, maxOutputTokens); }
  catch (e) { return { out: null, usage: usage(`refused:${(e as Error).message}`) }; }
  let res: ModelResult;
  try {
    res = await new Promise<ModelResult>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout")), opts.timeoutMs ?? 30_000);
      backend.complete({ modelClass: "small", purpose: "comm.evidence", system, user, maxOutputTokens }).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  } catch { const u = usage("failed"); budget.settle(u.costUsd); return { out: null, usage: u }; }
  const parsed = parseModelEvidence(res.text);
  const u = usage(parsed ? "ok" : "unsafe_output", res);
  budget.settle(u.costUsd);
  return { out: parsed, usage: u };
}
