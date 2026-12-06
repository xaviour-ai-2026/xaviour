/**
 * Release 112: a user's agreement to the Brief's reading before any of their mail goes to Anthropic's API.
 * The published Privacy Notice (19 Nov 2026) says existing users are told and asked first. So for everyone except the
 * founder's own pilot account (who consented when the pilot began), the Brief's reading is OFF until they agree:
 *   GET  /api/vnext/consent           → { needed, accepted, version }
 *   POST /api/vnext/consent {accept}  → records the agreement (or withdraws it with accept: false)
 * Stored on the user's own row (users.preferences, migration 0014: a JSON object merged key by key), under the key
 * "briefNotice": { version, acceptedAt }. No new table. A new version of the notice asks again.
 * Without it the user still has everything that runs on Amazon Bedrock in the EU (the notice they already accepted);
 * only the Anthropic-API reading, and the Brief letter built on it, wait.
 */
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import { reconcileFor } from "./gate";

type Env = Record<string, string | undefined>;
/** The notice this agreement refers to. Change it when the processing it describes changes: everyone is asked again. */
export const BRIEF_NOTICE_VERSION = "2026-11-19";

export interface ConsentStore { read(user: AuthenticatedUser): Promise<unknown>; write(user: AuthenticatedUser, value: { version: string; acceptedAt: string } | null): Promise<void> }
const pg: ConsentStore = {
  read: (user) => withTenantTransaction(user, async ({ client, userId }) => (await client.query<{ n: unknown }>("SELECT preferences -> 'briefNotice' AS n FROM users WHERE id = $1", [userId])).rows[0]?.n ?? null),
  write: (user, value) => withTenantTransaction(user, async ({ client, userId }) => {
    const r = value ? await client.query("UPDATE users SET preferences = preferences || $2::jsonb, updated_at = now() WHERE id = $1", [userId, JSON.stringify({ briefNotice: value })])
      : await client.query("UPDATE users SET preferences = preferences - 'briefNotice', updated_at = now() WHERE id = $1", [userId]);
    if (r.rowCount !== 1) throw new Error("consent: user row not found");
  }),
};

/** Pure: does a stored value agree to THIS notice? Anything off-shape is "no". */
export function acceptedIn(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as { version?: unknown; acceptedAt?: unknown };
  return p.version === BRIEF_NOTICE_VERSION && typeof p.acceptedAt === "string" && !Number.isNaN(Date.parse(p.acceptedAt));
}

const CACHE_MS = 60_000;
const gc = globalThis as typeof globalThis & { __xaviourConsent?: Map<string, { at: number; ok: boolean }> };
const cache = (gc.__xaviourConsent ??= new Map());
const key = (u: { tenantId: string; userId: string }) => `${u.tenantId}|${u.userId}`;

/** May this user's mail be read through Anthropic's API? The pilot account: yes. Anyone else: only once they agreed.
 *  A database outage reads as "no" (the reading simply waits); it never throws. */
export async function briefConsented(user: AuthenticatedUser, env: Env = process.env, store: ConsentStore = pg, now = Date.now()): Promise<boolean> {
  if (reconcileFor(user, env)) return true;
  const hit = cache.get(key(user));
  if (hit && now - hit.at < CACHE_MS) return hit.ok;
  let ok = false;
  try { ok = acceptedIn(await store.read(user)); } catch { ok = false; }
  cache.set(key(user), { at: now, ok });
  return ok;
}

/** Record or withdraw the agreement. Withdrawing stops further reading; classifications already stored stay until the
 *  user's data is erased (the notice's own route). */
export async function setBriefConsent(user: AuthenticatedUser, accept: boolean, store: ConsentStore = pg, now = Date.now()): Promise<void> {
  await store.write(user, accept ? { version: BRIEF_NOTICE_VERSION, acceptedAt: new Date(now).toISOString() } : null);
  cache.set(key(user), { at: now, ok: accept });
}
/** Tests: forget what was cached. */
export function resetConsentCache(): void { cache.clear(); }
