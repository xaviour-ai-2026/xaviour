/**
 * The strong-class reply drafter (reply preparation, opened on demand). The model sees ONLY what the slice's
 * prepareReply hands it: two party tokens and the facts the recipient is allowed to see (short labels in the model's
 * own earlier words, never a message body). It answers with a plain-text body and the fact ids it used. Anything that
 * is not a JSON object with a bounded plain body, or that carries a link, a long number or a token it was not given,
 * is refused whole: the slice then prepares nothing (the user answers themselves). The Guardian still checks disclosure
 * and claim support on the draft afterwards. Prompts and outputs are never stored or logged; usage is content-free.
 */
import { estimateCostUsd } from "../../../apps/web/server/ai/budget.ts";
import type { DraftOutput, ModelFailure } from "../stubModel.ts";
import type { ModelBackend, ModelBudget, ModelResult } from "./modelRouter.ts";
import type { DraftRequest } from "./plumbing.ts";
import type { ModelUsageRow } from "./store.ts";

export const DRAFT_SYSTEM = `You write a short, plain reply email on behalf of SELF_TOKEN (the account owner) to RECIPIENT_TOKEN.
People appear as tokens like PERSON_3: use the tokens exactly as given, never a name, never an address.
Use ONLY the facts listed. Do not add information, figures, dates, prices, promises or commitments that are not in the facts. Do not include links, credentials or long numbers.
Reply with ONLY a JSON object: {"body": string, "citedFactIds": [string]}.
"body" is plain text (no HTML, no markdown), at most 900 characters including greeting and sign-off, in the sender's own words, answering what was asked with the facts.
"citedFactIds" lists the ids of the facts the body relies on. JSON only.`;

const MAX_BODY = 1200;

/** Strict parse of the drafter's JSON. Null for anything outside the contract. */
export function parseDraftOutput(raw: string, request: DraftRequest): DraftOutput | null {
  const start = raw.indexOf("{"); const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let j: unknown;
  try { j = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const body = typeof o.body === "string" ? o.body.replace(/\r\n/g, "\n").trim() : "";
  if (!body || body.length > MAX_BODY) return null;
  if (/https?:\/\/|www\.|<[a-z!/]|@/i.test(body) || /\d{6,}/.test(body) || /\+?\d[\d\s().-]{6,}\d/.test(body)) return null;
  // Only the two tokens it was given may appear; any other PERSON_n is an invention.
  const allowed = new Set([request.recipientToken, request.selfToken]);
  for (const t of body.match(/PERSON_\d+/g) ?? []) if (!allowed.has(t)) return null;
  const known = new Set(request.facts.map((f) => f.id));
  const cited = Array.isArray(o.citedFactIds) ? o.citedFactIds.filter((x): x is string => typeof x === "string" && known.has(x)) : [];
  return { body, citedFactIds: [...new Set(cited)] };
}

export interface DraftResult { out: DraftOutput | ModelFailure; usage: ModelUsageRow }

/** One draft under budget. Never throws for model conditions. A refused shape returns an empty body: the slice says unsafe_output. */
export async function draftWithModel(backend: ModelBackend, budget: ModelBudget, request: DraftRequest, opts: { timeoutMs?: number } = {}): Promise<DraftResult> {
  const modelId = backend.modelIdFor("strong");
  const maxOutputTokens = 500;
  const system = DRAFT_SYSTEM.replaceAll("SELF_TOKEN", request.selfToken).replaceAll("RECIPIENT_TOKEN", request.recipientToken);
  const user = `Facts the reply may use:\n${request.facts.map((f) => `[${f.id}] ${f.text.slice(0, 160)}`).join("\n") || "(none)"}\n\nWrite the reply.`;
  const usage = (outcome: string, r?: Partial<ModelResult>): ModelUsageRow => ({ modelClass: "strong", modelId, purpose: "comm.prepare", inputTokens: r?.inputTokens ?? 0, outputTokens: r?.outputTokens ?? 0, costUsd: estimateCostUsd(modelId, r?.inputTokens ?? 0, r?.outputTokens ?? 0), latencyMs: r?.latencyMs ?? 0, outcome });
  try { budget.reserve(modelId, system.length + user.length, maxOutputTokens); }
  catch (e) { return { out: { failed: "budget_exceeded" }, usage: usage(`refused:${(e as Error).message}`) }; }
  let res: ModelResult;
  try {
    res = await new Promise<ModelResult>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout")), opts.timeoutMs ?? 45_000);
      backend.complete({ modelClass: "strong", purpose: "comm.prepare", system, user, maxOutputTokens, temperature: 0.3 }).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  } catch { const u = usage("failed"); budget.settle(u.costUsd); return { out: { failed: "timeout" }, usage: u }; }
  const parsed = parseDraftOutput(res.text, request);
  const u = usage(parsed ? "ok" : "unsafe_output", res);
  budget.settle(u.costUsd);
  return { out: parsed ?? { body: "", citedFactIds: [] }, usage: u };
}
