/**
 * Glue between the mobile Situation routes and the pipeline: resolve the user's connection health,
 * read their snapshot without waiting on Gmail, and project it. Shared by GET (projection), GET
 * (detail) and POST (actions) so all three always see exactly the same state for the same user.
 */
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import { createHmac } from "node:crypto";
import { getVault } from "../vault";
import { deriveSigningKey } from "../crypto";
import * as store from "../pipeline/store";
import * as drafts from "../pipeline/drafts";
import * as tidyApi from "../pipeline/tidyApi";
import { projectSituations } from "./situations";
import { EMPTY_HANDLED, handledMetrics } from "../pipeline/handledMetrics";
import type { MobileSituationsResponse } from "./situationsContract";

/** Connected / needs reconnect / never connected — the same reading /api/v1/moments gives the phone. */
export async function connectionOf(user: AuthenticatedUser, ctx: GoogleAccountContext | null): Promise<MobileSituationsResponse["connection"]> {
  if (ctx) return { state: "connected", accountLabel: ctx.account.email, reason: null };
  const accounts = await (await getVault()).listAccounts(user);
  const broken = accounts.find((a) => a.reconnectRequiredAt || a.revokedAt);
  return broken
    ? { state: "attentionRequired", accountLabel: broken.email, reason: broken.revokedAt ? "Access to this Google account was revoked. Reconnect to continue." : "Google needs you to reconnect this account." }
    : { state: "disconnected", accountLabel: null, reason: "No Google account is connected yet." };
}

/** The per-user secret behind opaque Situation ids (situations.publicId): HMAC(signing root/"situation-id", tenant:user). */
export async function idKeyFor(user: AuthenticatedUser): Promise<string> {
  return createHmac("sha256", await deriveSigningKey("situation-id")).update(`${user.tenantId}:${user.userId}`).digest("base64url");
}

export async function projectFor(user: AuthenticatedUser, ctx: GoogleAccountContext | null, idKey?: string) {
  const key = idKey ?? (await idKeyFor(user));
  const [snapshot, connection, tidyJob] = await Promise.all([
    store.getSnapshotNonBlocking(user, ctx),
    connectionOf(user, ctx),
    tidyApi.tidyJobStatus(user).catch(() => null),
  ]);
  const routine = snapshot.summary.handledQuietly;
  // Action-record metrics; a DB hiccup degrades to zeros (never to the index count masquerading as handled).
  const handled = await handledMetrics(user, routine, indexFor(user)).catch(() => ({ ...EMPTY_HANDLED, knownRoutine: routine }));
  const projection = projectSituations({ snapshot, connection, tidyJob, draftFor: (id) => drafts.getCachedDraft(id, user), now: Date.now(), idKey: key, handled });
  return { snapshot, projection };
}

/** The in-memory index for category labels on handled mail; null before the env exists. */
function indexFor(user: AuthenticatedUser) {
  try { return store.envForUser(user).index.getIndexedMessages(); } catch { return null; }
}
