/**
 * Truthful "Handled" metrics (2026-10-06) — from action and execution records, never from the index.
 *
 *   knownRoutine     the classifier understands it as routine (index categories) — NOT an action count
 *   handledCurrent   messages Xaviour archived that are still archived by Xaviour (moved, not restored)
 *   verifiedHandled  the subset whose execution was confirmed against live Gmail state (0018 verification)
 *   handledRecently  moved in the last 7 days
 *   restored         brought back (any), and `restoredVerified` where the inverse was confirmed
 *   unknown          items whose provider outcome is unresolved (execution UNKNOWN / ambiguous verification)
 * Counts only; no message ids leave this module. Categories come from the in-memory index when provided.
 */
import type { AuthenticatedUser } from "../identity";
import { withTenantTransaction } from "../db";
import type { IndexedMessage } from "./indexer";
import { safeNoiseCategory, type SafeNoiseCategory } from "./tidyEligibility";

export interface HandledMetrics {
  knownRoutine: number;
  handledCurrent: number;
  verifiedHandled: number;
  handledRecently: number;
  restored: number;
  restoredVerified: number;
  unknown: number;
  /** Optional: what the currently handled mail is, by friendly category. */
  categories: { key: SafeNoiseCategory; count: number }[];
}

const RECENT_DAYS = 7;

export async function handledMetrics(user: AuthenticatedUser, knownRoutine: number, index: IndexedMessage[] | null = null): Promise<HandledMetrics> {
  return withTenantTransaction(user, async ({ client, userId }) => {
    const r = await client.query(
      `WITH items AS (
         SELECT i.state, i.reason, e.completed_at AS handled_at,
                e.state AS exec_state, e.verification AS exec_verification, e.reversed_by,
                r.state AS undo_state, r.verification AS undo_verification
         FROM tidy_job_items i
         JOIN tidy_jobs j ON j.tenant_id = i.tenant_id AND j.id = i.job_id
         LEFT JOIN action_executions e ON e.tenant_id = i.tenant_id AND e.id = i.execution_id
         LEFT JOIN action_executions r ON r.tenant_id = e.tenant_id AND r.id = e.reversed_by
         WHERE j.user_id = $1
       )
       SELECT
         count(*) FILTER (WHERE state = 'moved' AND exec_state = 'SUCCEEDED' AND reversed_by IS NULL)::int AS handled_current,
         count(*) FILTER (WHERE state = 'moved' AND exec_state = 'SUCCEEDED' AND reversed_by IS NULL AND exec_verification = 'verified')::int AS verified_handled,
         count(*) FILTER (WHERE state = 'moved' AND exec_state = 'SUCCEEDED' AND reversed_by IS NULL AND handled_at >= now() - make_interval(days => $2))::int AS handled_recently,
         count(*) FILTER (WHERE state = 'restored')::int AS restored,
         count(*) FILTER (WHERE state = 'restored' AND undo_state = 'SUCCEEDED' AND undo_verification = 'verified')::int AS restored_verified,
         count(*) FILTER (WHERE exec_state IN ('UNKNOWN_NEEDS_RECONCILE','EXTERNAL_STARTED') OR exec_verification = 'ambiguous' OR undo_state IN ('UNKNOWN_NEEDS_RECONCILE','EXTERNAL_STARTED') OR (state = 'failed' AND reason LIKE 'verify%'))::int AS unknown
       FROM items`,
      [userId, RECENT_DAYS],
    );
    const row = r.rows[0] ?? {};
    let categories: HandledMetrics["categories"] = [];
    if (index) {
      const ids = await client.query(
        `SELECT i.message_id FROM tidy_job_items i JOIN tidy_jobs j ON j.tenant_id = i.tenant_id AND j.id = i.job_id
         JOIN action_executions e ON e.tenant_id = i.tenant_id AND e.id = i.execution_id
         WHERE j.user_id = $1 AND i.state = 'moved' AND e.state = 'SUCCEEDED' AND e.reversed_by IS NULL`, [userId]);
      const moved = new Set(ids.rows.map((x) => String(x.message_id)));
      const counts = new Map<SafeNoiseCategory, number>();
      for (const m of index) {
        if (!moved.has(m.id)) continue;
        const c = safeNoiseCategory(m, Date.now()) ?? (m.category === "notification" ? "expired" : null);
        if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
      }
      categories = [...counts].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
    }
    return {
      knownRoutine,
      handledCurrent: Number(row.handled_current ?? 0),
      verifiedHandled: Number(row.verified_handled ?? 0),
      handledRecently: Number(row.handled_recently ?? 0),
      restored: Number(row.restored ?? 0),
      restoredVerified: Number(row.restored_verified ?? 0),
      unknown: Number(row.unknown ?? 0),
      categories,
    };
  });
}

export const EMPTY_HANDLED: HandledMetrics = { knownRoutine: 0, handledCurrent: 0, verifiedHandled: 0, handledRecently: 0, restored: 0, restoredVerified: 0, unknown: 0, categories: [] };
