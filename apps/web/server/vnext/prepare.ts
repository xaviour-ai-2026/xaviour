/**
 * Reply preparation for the real app: when the user opens a Situation that needs their reply (OPEN_ASK, next move
 * theirs) and no reply is presented yet, the strong model is asked ONCE per (Situation, context version) per process,
 * under the user's daily budget, and the slice builds the proposal (vnext/src/api/prepare.ts). The draft text lives in
 * this process's memory only (the design's accepted limit): after a restart the user re-opens and it is prepared again.
 * What a prepared reply is bound to, all server-side: the Situation and its version, the context version, the
 * recipient set (from the thread's stored headers; re-validated by the engine against the live thread), the anchor
 * message, the content hash, and, at send time, the engine's draft revision. Sends themselves stay behind
 * XAVIOUR_VNEXT_SENDS_ENABLED.
 */
import { projectSituation } from "../../../../vnext/src/clientProjection.ts";
import { installAndPrepare, requestDraft } from "../../../../vnext/src/api/prepare.ts";
import { draftKey, type DraftRequest } from "../../../../vnext/src/shadow/plumbing.ts";
import type { DraftOutput } from "../../../../vnext/src/stubModel.ts";
import type { DraftResult } from "../../../../vnext/src/shadow/draftModel.ts";
import type { ModelUsageRow } from "../../../../vnext/src/shadow/store.ts";
import type { AuthenticatedUser } from "../identity";
import { probedBackend } from "./bedrock";
import { saveSpend, spendGate, userCapUsd } from "./spendGuard";
import type { UserSystem } from "./data";

export type PrepareOutcome = "prepared" | "nothing" | "already_tried" | "no_model" | "refused" | "skipped";

export interface PrepareWiring {
  env: Record<string, string | undefined>;
  /** The drafter under this user's budget, or null when the model is off or unavailable. */
  drafter(user: AuthenticatedUser): Promise<((request: DraftRequest) => Promise<DraftResult>) | null>;
  recordSpend(user: AuthenticatedUser, rows: ModelUsageRow[]): Promise<void>;
}


export const defaultPrepareWiring = (): PrepareWiring => ({
  env: process.env,
  drafter: async (user) => {
    if (process.env.XAVIOUR_VNEXT_MODEL === "off") return null;
    const backend = await probedBackend();
    if (!backend) return null;
    const { ModelBudget } = await import("../../../../vnext/src/shadow/modelRouter.ts");
    const { draftWithModel } = await import("../../../../vnext/src/shadow/draftModel.ts");
    // Both daily limits, closed when a total cannot be read (spendGuard.ts); before 6 Dec 2026 only the user's own cap was asked here.
    const gate = await spendGate(user);
    if (!gate.ok) return null;
    const spent = gate.spentTodayUsd;
    const budget = new ModelBudget({ dailyCapUsd: userCapUsd(), spentTodayUsd: spent, runCapUsd: Number(process.env.XAVIOUR_VNEXT_MODEL_RUN_USD ?? 0.25) });
    return (request) => draftWithModel(backend, budget, request);
  },
  recordSpend: (user, rows) => saveSpend(user, rows),   // a failed write is logged and still counted (spendGuard.ts)
});

/**
 * Which context version was last tried per Situation, PER LOADED SYSTEM: a rebuild (after an ingest, a journal failure
 * or a restart) starts afresh, so a reply lost with the old system's memory is prepared again on the next open.
 */
const triedBySystem = new WeakMap<object, Map<string, number>>();
const triedFor = (sys: object) => { let m = triedBySystem.get(sys); if (!m) { m = new Map(); triedBySystem.set(sys, m); } return m; };

/**
 * Drafts already paid for, per user, reused when a rebuild (any new mail) dropped the system that held them: keyed by
 * the facts the draft was asked for (token-independent), so a reply is reused only for exactly the same facts and the
 * model is not asked again. Without it the user's Approve vanished whenever mail arrived mid-review. Bounded and timed.
 */
const DRAFT_TTL_MS = 60 * 60 * 1000, DRAFTS_PER_USER = 50;
const drafted = new Map<string, Map<string, { request: DraftRequest; out: DraftOutput; at: number }>>();
const userKey = (u: AuthenticatedUser) => `${u.tenantId}:${u.userId}`;
function reusable(user: AuthenticatedUser, request: DraftRequest, now = Date.now()): { request: DraftRequest; out: DraftOutput } | null {
  const hit = drafted.get(userKey(user))?.get(draftKey(request));
  return hit && now - hit.at < DRAFT_TTL_MS ? hit : null;
}
function remember(user: AuthenticatedUser, request: DraftRequest, out: DraftOutput, now = Date.now()): void {
  const mine = drafted.get(userKey(user)) ?? new Map();
  mine.delete(draftKey(request));
  mine.set(draftKey(request), { request, out, at: now });
  while (mine.size > DRAFTS_PER_USER) mine.delete(mine.keys().next().value!);
  drafted.set(userKey(user), mine);
}
export function resetPreparedForTests(): void { drafted.clear(); /* per-system maps die with their systems */ }

/** Called under the user's lock, on the detail read, before the detail is projected. Never throws: a failure prepares nothing. */
export async function prepareOnOpen(user: AuthenticatedUser, loaded: UserSystem, situationId: string, w: PrepareWiring = defaultPrepareWiring()): Promise<PrepareOutcome> {
  if (!loaded.durable) return "skipped";
  const card = projectSituation(loaded.sys, loaded.session, situationId);
  if (!card || card.reasonCode !== "OPEN_ASK" || card.nextMoveOwner !== "USER" || card.preparedAction) return "nothing";
  const tried = triedFor(loaded.sys);
  const contextVersion = loaded.sys.store.get(situationId).contextVersion;
  if (tried.get(situationId) === contextVersion) return "already_tried";
  tried.set(situationId, contextVersion);
  try {
    const request = requestDraft(loaded.sys, situationId);
    if (!request) return "nothing";
    const again = reusable(user, request);
    if (again) return installAndPrepare(loaded.sys, situationId, again.request, again.out) ? "prepared" : "refused";
    const draft = await w.drafter(user);
    if (!draft) return "no_model";
    const r = await draft(request);
    await w.recordSpend(user, [r.usage]).catch((err: unknown) => console.warn(`[vnext] spend not recorded: ${err instanceof Error ? err.name : typeof err}`));
    if ("failed" in r.out) return "refused";
    remember(user, request, r.out);
    return installAndPrepare(loaded.sys, situationId, request, r.out) ? "prepared" : "refused";
  } catch (err) {
    console.warn(`[vnext] prepare failed: ${err instanceof Error ? err.name : typeof err}`);
    return "refused";
  }
}
