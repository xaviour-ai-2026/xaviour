/**
 * Drafting benchmark (synthetic facts only, no mailbox data): six reply requests through the strong-class drafter for each
 * candidate model. Prints every draft with tokens, latency and cost so the drafts can be scored blind afterwards.
 * Usage: node --import ./tools/register.ts tools/bench-draft.ts <modelKey...>
 */
import { BedrockBackend } from "../src/shadow/bedrockBackend.ts";
import { draftWithModel } from "../src/shadow/draftModel.ts";
import { MODEL_IDS, ModelBudget } from "../src/shadow/modelRouter.ts";
import type { DraftRequest } from "../src/shadow/plumbing.ts";

const R = (facts: string[]): DraftRequest => ({ recipientToken: "PERSON_2", selfToken: "PERSON_1", facts: facts.map((text, i) => ({ id: `f${i + 1}`, text })) });
const CASES: { name: string; request: DraftRequest }[] = [
  { name: "confirm-meeting", request: R(["PERSON_2 asked to move Thursday's 10:00 call", "PERSON_1 is free Thursday 14:00 or Friday 09:30", "PERSON_1 prefers Friday"]) },
  { name: "decline-politely", request: R(["PERSON_2 asked PERSON_1 to speak at an event on 12 November", "PERSON_1 is travelling that week", "PERSON_1 would like to be asked again next year"]) },
  { name: "answer-data-question", request: R(["PERSON_2 asked where customer data is stored", "Data is stored in the EU only", "A written data-processing summary can be sent on request"]) },
  { name: "chase-missing-document", request: R(["PERSON_2 promised the signed lease mark-up by end of last week", "Nothing has arrived", "PERSON_1 needs it before the signing on Friday"]) },
  { name: "invoice-query", request: R(["PERSON_2 sent an invoice for March", "The amount is higher than the quote", "PERSON_1 asks for an itemised breakdown before paying"]) },
  { name: "short-thanks", request: R(["PERSON_2 sent the final slides", "PERSON_1 has what is needed", "No further action from PERSON_2"]) },
];
const keys = process.argv.slice(2);
const out: Record<string, unknown> = {};
for (const key of keys) {
  const modelId = MODEL_IDS[key as keyof typeof MODEL_IDS];
  const b = new BedrockBackend(); (b as unknown as { strong: string }).strong = modelId;
  const budget = new ModelBudget({ dailyCapUsd: 2, spentTodayUsd: 0, runCapUsd: 2 });
  // The drafter folds every failure into "timeout"; one direct call first so a real error (access, model id) is visible.
  try { await b.complete({ modelClass: "strong", purpose: "probe", system: "Reply with the single word OK.", user: "OK?", maxOutputTokens: 5 }); }
  catch (e) { console.error(`${key}: cannot invoke ${modelId}: ${(e as Error).message.slice(0, 200)}`); out[key] = { modelId, error: (e as Error).message.slice(0, 200) }; continue; }
  const results = [];
  for (const c of CASES) {
    const r = await draftWithModel(b, budget, c.request);
    results.push({ case: c.name, ok: !("failed" in r.out), body: "failed" in r.out ? `FAILED: ${r.out.failed}` : r.out.body, cited: "failed" in r.out ? [] : r.out.citedFactIds, inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, latencyMs: r.usage.latencyMs, costUsd: Number(r.usage.costUsd.toFixed(5)) });
  }
  out[key] = { modelId, ok: results.filter((x) => x.ok).length, avgLatencyMs: Math.round(results.reduce((a, x) => a + x.latencyMs, 0) / results.length), costUsd: Number(results.reduce((a, x) => a + x.costUsd, 0).toFixed(5)), results };
  console.error(`${key}: ok ${out[key] && (out[key] as { ok: number }).ok}/${CASES.length}`);
}
console.log(JSON.stringify(out, null, 1));
