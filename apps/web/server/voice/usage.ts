/**
 * Voice allowance — metering, not billing.
 *
 * An internal fair-use ceiling so a runaway client or a stuck record button
 * cannot quietly spend real money. It is a counter and a limit; there is no
 * plan, no paywall, no upgrade path, and nothing user-visible beyond a plain
 * "you have used this week's voice time" when it trips.
 *
 * The ledger stores duration, user, timestamp and model. It never stores audio,
 * transcripts or intents — see db/migrations/0007_voice_usage.sql.
 */
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";

/** Weekly allowance per user, in seconds. Server-side config. */
export const WEEKLY_ALLOWANCE_SECONDS = Number(
  process.env.XAVIOUR_VOICE_WEEKLY_SECONDS ?? 90 * 60,
);

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface Allowance {
  usedSeconds: number;
  limitSeconds: number;
  remainingSeconds: number;
  exceeded: boolean;
}

/** Rolling 7-day usage for this user. */
export async function currentAllowance(user: AuthenticatedUser): Promise<Allowance> {
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const usedSeconds = await withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    const r = await client.query(
      `SELECT COALESCE(SUM(duration_seconds), 0)::int AS used
         FROM voice_usage
        WHERE tenant_id = $1 AND user_id = $2 AND created_at >= $3`,
      [tenantId, userId, since],
    );
    return Number(r.rows[0]?.used ?? 0);
  });

  return {
    usedSeconds,
    limitSeconds: WEEKLY_ALLOWANCE_SECONDS,
    remainingSeconds: Math.max(0, WEEKLY_ALLOWANCE_SECONDS - usedSeconds),
    exceeded: usedSeconds >= WEEKLY_ALLOWANCE_SECONDS,
  };
}

/**
 * Record one transcription. Called AFTER the model returns, because the real
 * duration is only known then — the pre-flight check uses the rolling total,
 * so a single long turn can overshoot the ceiling once and no further.
 */
export async function recordUsage(
  user: AuthenticatedUser,
  input: { durationSeconds: number; model: string },
): Promise<void> {
  await withTenantTransaction(user, async ({ client, tenantId, userId }) => {
    await client.query(
      `INSERT INTO voice_usage (tenant_id, user_id, model, duration_seconds)
       VALUES ($1, $2, $3, $4)`,
      [tenantId, userId, input.model, Math.max(0, Math.round(input.durationSeconds))],
    );
  });
}

/**
 * Voice also stops at the two daily model limits (the user's own and the service-wide one), beside the weekly
 * allowance above. Voice has no dollar cost recorded (owner, 6 Dec 2026: gate only), so this only asks whether
 * the other model work has already reached a limit today. Unreadable spend counts as reached, like every model call.
 * The import is lazy so the allowance code stays free of the spend store for callers that never ask.
 */
export async function voiceSpendPaused(user: { tenantId: string; userId: string }, gate?: (u: { tenantId: string; userId: string }) => Promise<{ ok: boolean }>): Promise<boolean> {
  const ask = gate ?? (await import("../vnext/spendGuard")).spendGate;
  // A failure to ask is treated like an unreadable total: paused, never an unhandled error in the route.
  return !(await ask(user).catch(() => ({ ok: false }))).ok;
}
