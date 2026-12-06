/**
 * Brief page memory list (release 100, owner-approved v12 plan): what Xaviour has been told to treat as "Not relevant",
 * and "Forget" on one rule. Pilot owner only (briefPageFor); everyone else gets 404.
 *   memoryList  GET  /api/vnext/memory            → {rules: [{id, senderDomain, kind}]}: the live rules, closed codes only
 *   pauseRule   POST /api/vnext/memory/:id/pause {paused} → {ok: true, paused}: release 110, the rule stays listed but
 *                                                    stops (or starts again) applying; needs migration 0028
 *   forgetRule  POST /api/vnext/memory/:id/forget → {ok: true}: the rule is revoked (revoked_at set), never deleted, so
 *                                                    what was hidden and why stays explainable
 * Reads and writes go through PgStateStore inside the user's tenant transaction (row security on tenant AND user), the
 * same way stateData.ts pgMemoryWriter does. Nothing here touches message text.
 */
import { PgStateStore } from "../../../../vnext/src/state/pgStateStore.ts";
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import { briefPageFor } from "./briefShadow";

type Env = Record<string, string | undefined>;
export interface ApiResult { status: number; body: unknown }
/** The two store calls this needs, so the routes are testable without a database. */
export interface MemoryStore {
  listMemoryRules(): Promise<{ id: string; senderDomain: string; kind: string; paused: boolean }[]>;
  revokeMemoryRule(id: string): Promise<number>;
  setMemoryRulePaused(id: string, paused: boolean): Promise<number>;
}
export type WithMemoryStore = <T>(user: AuthenticatedUser, fn: (s: MemoryStore) => Promise<T>) => Promise<T>;

const realStore: WithMemoryStore = (user, fn) => withTenantTransaction(user, ({ client }) => fn(new PgStateStore(client, { tenantId: user.tenantId, userId: user.userId })));
const NOT_FOUND: ApiResult = { status: 404, body: { error: "not_found" } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The owner's live memory rules, oldest-first as the store returns them. */
export async function memoryList(user: AuthenticatedUser, env: Env = process.env, withStore: WithMemoryStore = realStore): Promise<ApiResult> {
  if (!briefPageFor(user, env)) return NOT_FOUND;
  const rules = await withStore(user, (s) => s.listMemoryRules());
  return { status: 200, body: { rules: rules.map((r) => ({ id: r.id, senderDomain: r.senderDomain, kind: r.kind, paused: r.paused })) } };
}

/** Pause one rule or switch it back on. 404 as forgetRule; 409 when the database cannot pause yet (migration 0028 not applied). */
export async function pauseRule(user: AuthenticatedUser, id: string, body: unknown, env: Env = process.env, withStore: WithMemoryStore = realStore): Promise<ApiResult> {
  if (!briefPageFor(user, env)) return NOT_FOUND;
  const paused = (body as { paused?: unknown } | null)?.paused;
  if (typeof id !== "string" || !UUID.test(id)) return NOT_FOUND;
  if (typeof paused !== "boolean") return { status: 400, body: { error: "invalid_request", reasons: ["PAUSED"] } };
  const n = await withStore(user, (s) => s.setMemoryRulePaused(id.toLowerCase(), paused));
  if (n < 0) return { status: 409, body: { error: "refused", reasons: ["NOT_AVAILABLE"] } };
  return n > 0 ? { status: 200, body: { ok: true, paused } } : NOT_FOUND;
}

/** Revoke one rule by id. A malformed id, someone else's rule or one already forgotten is 404 (row security hides others'). */
export async function forgetRule(user: AuthenticatedUser, id: string, env: Env = process.env, withStore: WithMemoryStore = realStore): Promise<ApiResult> {
  if (!briefPageFor(user, env)) return NOT_FOUND;
  // Validated before any query: a non-UUID would make Postgres raise inside the transaction.
  if (typeof id !== "string" || !UUID.test(id)) return NOT_FOUND;
  const n = await withStore(user, (s) => s.revokeMemoryRule(id.toLowerCase()));
  return n > 0 ? { status: 200, body: { ok: true } } : NOT_FOUND;
}
