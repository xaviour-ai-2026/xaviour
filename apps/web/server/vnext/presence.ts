/**
 * Dormant-account pause for the 15-minute background sync (27 Nov 2026).
 *
 * Why: the sync read every enrolled mailbox for ever, so an account nobody had opened for weeks still spent model money
 * on each new email (one beta account: $2.85 with no visit since 12 Oct). Now an account with no sign of its owner for
 * DORMANT_DAYS is skipped by the background sync only. Opening the Dock or Brief is unaffected: that read runs its own
 * refresh, stamps the open, and the next tick includes the account again.
 *
 * "A sign of the owner" is the latest of: a Dock / Brief load (users.preferences.lastOpenedAt, written here), a decision
 * taken (vnext_user_actions), an Ask question (vnext_model_spend rows with purpose ask.*), a mobile session seen, the
 * enrolment itself and the Google connection. Web sessions are cookies only, so the open stamp is the one new write.
 * No schema change: lastOpenedAt is a key in the existing preferences JSON. Everything runs inside the owner's tenant
 * transaction (FORCE RLS), stores a timestamp only, and fails open: a query error means "not dormant", never a pause.
 */
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";

export const DORMANT_DAYS = 7;
const DAY_MS = 86_400_000;
/** Write the open stamp at most this often per user per process: the Dock polls every few seconds. */
const STAMP_EVERY_MS = 60 * 60_000;
const stamped = new Map<string, number>();
const keyOf = (u: { tenantId: string; userId: string }) => `${u.tenantId}|${u.userId}`;

/** Record that the owner opened Xaviour (throttled, fire-and-forget, never throws). */
export function noteOpened(user: AuthenticatedUser, now: number = Date.now()): void {
  const k = keyOf(user), last = stamped.get(k);
  if (last !== undefined && now - last < STAMP_EVERY_MS) return;
  stamped.set(k, now);
  void withTenantTransaction(user, async ({ client, userId }) => {
    await client.query(`UPDATE users SET preferences = preferences || jsonb_build_object('lastOpenedAt', $2::text) WHERE id = $1`, [userId, new Date(now).toISOString()]);
  }).catch((err) => {
    stamped.delete(k); // retry on the next read
    console.warn(`[vnext] open stamp not saved: ${err instanceof Error ? err.name : typeof err}`);
  });
}

/** The latest sign of the owner (ms since epoch), or null when there is none at all. Throws on a database error. */
export async function lastActiveAt(user: AuthenticatedUser): Promise<number | null> {
  return withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    const r = await client.query<{ at: Date | null }>(
      `SELECT GREATEST(
         (SELECT (preferences->>'lastOpenedAt')::timestamptz FROM users WHERE tenant_id = $1 AND id = $2),
         (SELECT max(created_at) FROM vnext_user_actions WHERE tenant_id = $1 AND user_id = $2),
         (SELECT max(at) FROM vnext_model_spend WHERE tenant_id = $1 AND user_id = $2 AND purpose LIKE 'ask.%'),
         (SELECT max(last_seen_at) FROM mobile_sessions WHERE tenant_id = $1 AND user_id = $2),
         (SELECT max(enrolled_at) FROM vnext_enrollment WHERE tenant_id = $1 AND user_id = $2 AND unenrolled_at IS NULL),
         (SELECT max(connected_at) FROM google_accounts WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL)
       ) AS at`,
      [tenantId, userId],
    );
    const at = r.rows[0]?.at;
    return at ? new Date(at).getTime() : null;
  });
}

/** Dormant = a known last sign older than DORMANT_DAYS. No sign at all is not dormant (nothing to judge by). */
export const isDormant = (lastActive: number | null, now: number, days: number = DORMANT_DAYS): boolean =>
  lastActive !== null && now - lastActive > days * DAY_MS;

/** Test seam. */
export function resetPresenceForTests(): void { stamped.clear(); }
