/**
 * Reply preparation on demand (design §2: the strong model runs when the user opens a decision, never ahead of time).
 * The slice prepares replies synchronously inside a turn (capabilities.prepareReply -> sys.model.draft). Over durable
 * state the model is the ReadingCacheModel, which answers a draft only once one was installed for exactly those facts;
 * otherwise it records what the turn asked for. So preparation is two turns around one asynchronous model call:
 *   requestDraft      run the "user opened the decision" turn; the request the slice made (tokens + facts) comes back
 *   installAndPrepare install the model's answer for that request and run the same turn again: the slice now builds
 *                     the proposal itself, with everything a reply is bound to (Situation and context version,
 *                     recipients from the thread's stored headers, the anchor message, the content hash, the Guardian).
 * Nothing here calls a model, a provider or a database; the application wires the model (server/vnext/prepare.ts).
 */
import { openDecision } from "../orchestrator.ts";
import type { ReadingCacheModel, DraftRequest } from "../shadow/plumbing.ts";
import type { DraftOutput } from "../stubModel.ts";
import type { Sys } from "../system.ts";
import type { Proposal } from "../types.ts";

/** What the slice would ask the strong model for this Situation now, or null when nothing is to be prepared. */
export function requestDraft(sys: Sys, situationId: string): DraftRequest | null {
  const cache = sys.model as ReadingCacheModel;
  cache.pendingDraft = null;
  openDecision(sys, situationId);
  const request = cache.pendingDraft;
  cache.pendingDraft = null;
  return request;
}

/** The model's answer installed, the turn re-run: the presented proposal, or null when the slice refused to prepare. */
export function installAndPrepare(sys: Sys, situationId: string, request: DraftRequest, out: DraftOutput): Proposal | null {
  const cache = sys.model as ReadingCacheModel;
  cache.installDraft(request, out);
  openDecision(sys, situationId);
  const latest = sys.proposals.latest(situationId);
  return latest && latest.status === "presented" ? latest : null;
}
