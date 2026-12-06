/**
 * Tidy recovery sweep (Phase C, 2026-09-22) — runs at the start of every job step, under the job's lease.
 *
 * A Gmail write can end three ways the normal path cannot record: the call failed after it started
 * (UNKNOWN_NEEDS_RECONCILE), the process died mid-call (EXTERNAL_STARTED forever), or the process died
 * after Gmail succeeded but before the audit row and the job items were written (SUCCEEDED, no audit).
 * In all three the messages may already be archived — and re-running the batch would find them "already
 * archived", skip them, and leave them outside Undo. This sweep finds such executions for THIS job's own
 * still-open items, settles them from live Gmail label state (engine.reconcileUnknown — metadata only,
 * never a repeated write), and links what really moved to an audit entry and the job items so Undo
 * restores exactly that. Reversals (Undo batches) get the same treatment.
 *
 * Scope is deliberately narrow: only executions on this account since the job started whose targets
 * intersect this job's open items. Everything else is left alone. Deterministic audit ids
 * (`act-rc-<execution>`) make a re-run after a crash idempotent.
 */
import { actionRepository as repo, reconcileUnknown, STALE_EXTERNAL_SECONDS } from "../actions/engine";
import { verifyExecution, type VerifyDeps } from "../actions/verify";
import type { AuthenticatedUser } from "../identity";
import { resolveDefaultAccountContext } from "../google/accountContext";
import type { UnsettledMailExecution } from "../actions/repository";
import type { AuditEntry } from "./actions";
import type { PipelineEnv } from "./env";
import type { JobItem, JobRecord, TidyJobStore } from "./tidyJobs";
import { GONE_FROM_TRASH } from "../actions/gmailAdapter";

/** The stored reason of an item an Undo could not bring back because Gmail had deleted it from Trash (release 111).
 *  Defined here, not in tidyJobs.ts: that module imports this one, and a value import back would be a cycle. */
export const LOST_REASON = "undo: deleted from Trash by Gmail";

/** `wait`: a live Gmail call still owns one of this job's ids — the step must not touch them yet. */
export type RecoveryResult = "clear" | "wait";

export interface RecoveryDeps {
  list: typeof repo.listUnsettledMailExecutions;
  reconcile: typeof reconcileUnknown;
  /** Re-verification of successes whose post-write re-read failed (0018). Optional: tests may omit it. */
  listUnverified?: typeof repo.listUnverifiedMailExecutions;
  verify?: (user: AuthenticatedUser, exec: Parameters<typeof verifyExecution>[2]) => Promise<unknown>;
}
const REAL: RecoveryDeps = {
  list: repo.listUnsettledMailExecutions, reconcile: reconcileUnknown, listUnverified: repo.listUnverifiedMailExecutions,
  verify: async (user, exec) => { const ctx = await resolveDefaultAccountContext(user); return ctx ? verifyExecution(user, ctx, exec) : null; },
};
/** Unverified successes re-read per step: bounded so a step never spends more than ~3 batches of metadata on it. */
const REVERIFY_PER_STEP = 3;

const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export async function recoverInFlight(store: TidyJobStore, env: PipelineEnv, job: JobRecord, deps: RecoveryDeps = REAL): Promise<RecoveryResult> {
  // Successes Gmail accepted but the re-read could not confirm: verify again (bounded). An ambiguous result
  // moves the execution to UNKNOWN below, where the normal reconcile settles it from live state.
  if (deps.listUnverified && deps.verify) {
    const unverified = await deps.listUnverified(env.user, job.googleAccountId, job.startedAt, REVERIFY_PER_STEP).catch(() => []);
    for (const exec of unverified) await deps.verify(env.user, exec).catch(() => undefined);
  }
  const found = await deps.list(env.user, job.googleAccountId, job.startedAt, STALE_EXTERNAL_SECONDS);
  if (found.length === 0) return "clear";
  const items = await store.listItems(job.jobId);
  let result: RecoveryResult = "clear";
  for (const u of found) {
    const outcome = u.execution.reversalOf ? await recoverReversal(store, env, job, items, u, deps) : await recoverForward(store, env, job, items, u, deps);
    if (outcome === "wait") result = "wait";
  }
  return result;
}

/** A forward archive: link the ids that really moved to an audit entry and mark those items moved. */
async function recoverForward(store: TidyJobStore, env: PipelineEnv, job: JobRecord, items: JobItem[], u: UnsettledMailExecution, deps: RecoveryDeps): Promise<RecoveryResult> {
  const open = new Set(items.filter((i) => (i.state === "pending" || i.state === "failed") && !i.auditId).map((i) => i.messageId));
  const targets = u.proposalMessageIds.filter((id) => open.has(id));
  if (targets.length === 0) {
    // Release 111: an execution whose items are ALREADY linked can still fall back to unknown (a late verification
    // found a message out of place). Nothing else would settle it, and Undo refuses an unknown execution, so it is
    // reconciled here from live labels; the items keep their links. Not this job's execution: left alone.
    const linked = items.some((i) => i.executionId === u.execution.id);
    if (linked && !u.orphan && !u.inFlight) { const r = await deps.reconcile(env.user, u.execution.id); if (!r.ok) console.warn(`[tidy-recover] ${u.execution.id.slice(0, 8)}: ${r.reason}`); }
    return "clear";
  }
  if (u.inFlight) return "wait";

  let executed: string[];
  let labelId: string | undefined;
  if (u.orphan) {
    executed = idsOf(u.execution.result?.executedIds);
    labelId = typeof u.execution.googleResourceRef?.labelId === "string" ? u.execution.googleResourceRef.labelId : undefined;
  } else {
    const r = await deps.reconcile(env.user, u.execution.id);
    if (!r.ok) { console.warn(`[tidy-recover] ${u.execution.id.slice(0, 8)}: ${r.reason}`); return "clear"; }
    if (r.state === "FAILED_RETRYABLE") { console.log(`[tidy-recover] ${u.execution.id.slice(0, 8)}: nothing applied at Google — batch stays retryable`); return "clear"; }
    executed = r.executedIds;
    labelId = r.labelId;
  }
  const moved = executed.filter((id) => open.has(id));
  if (moved.length === 0) return "clear";

  const existing = env.audit.list().find((e) => e.executionId === u.execution.id);
  const auditId = existing?.auditId ?? `act-rc-${u.execution.id}`;
  if (!existing) {
    const entry: AuditEntry = {
      auditId, at: new Date().toISOString(), action: job.lane === "reference" ? "archiveReference" : job.lane === "safe_noise_trash" ? "trashSafeNoise" : "quarantineSafeNoise", requestedBy: "user", userConfirmed: true,
      requestedIds: targets.length, executedIds: executed, skippedIds: targets.filter((id) => !executed.includes(id)).map((id) => ({ id, reason: "not applied at Google (reconciled)" })),
      labelId, executionId: u.execution.id, reversible: true, note: `Tidy job ${job.jobId} (recovered)`,
    };
    env.audit.append(entry);
  }
  // Audit row first: an item must never point at an audit id that is not stored.
  if (!(await env.audit.flush())) throw new Error("Recovered audit entry could not be stored yet; will retry.");
  await store.markItems(job.jobId, moved, "moved", { auditId, executionId: u.execution.id, reason: "recovered" });
  console.log(`[tidy-recover] ${u.execution.id.slice(0, 8)}: ${moved.length} archived message(s) linked to Undo`);
  return "clear";
}

/** An Undo batch: once the reversal is verified, record the undo and mark that batch's items restored. */
async function recoverReversal(store: TidyJobStore, env: PipelineEnv, job: JobRecord, items: JobItem[], u: UnsettledMailExecution, deps: RecoveryDeps): Promise<RecoveryResult> {
  const batch = items.filter((i) => i.state === "moved" && i.executionId === u.execution.reversalOf);
  if (batch.length === 0) return "clear";
  if (u.inFlight) return "wait";

  let restored: string[];
  if (u.orphan) {
    restored = idsOf(u.execution.result?.executedIds);
    await repo.markReversed(env.user, u.execution.reversalOf!, u.execution.id); // the crash may have beaten this link
  } else {
    const r = await deps.reconcile(env.user, u.execution.id);
    if (!r.ok) { console.warn(`[tidy-recover] undo ${u.execution.id.slice(0, 8)}: ${r.reason}`); return "clear"; }
    if (r.state === "FAILED_RETRYABLE") return "clear"; // the normal undo retry converges from here
    restored = r.executedIds;
  }

  if (!env.audit.list().some((e) => e.executionId === u.execution.reversalOf)) await env.audit.reload();
  const prior = env.audit.list().find((e) => e.executionId === u.execution.reversalOf);
  const at = new Date().toISOString();
  if (!env.audit.list().some((e) => e.executionId === u.execution.id)) {
    env.audit.append({
      auditId: `act-rc-${u.execution.id}`, at, action: "undoBatch", requestedBy: "user", userConfirmed: true,
      requestedIds: batch.length, executedIds: restored, skippedIds: [], labelId: prior?.labelId, executionId: u.execution.id,
      reversible: true, undoOfAuditId: prior?.auditId ?? batch[0]?.auditId, note: `Undo tidy job ${job.jobId} (recovered)`,
    });
  }
  if (prior) env.audit.markUndone(prior.auditId, at);
  if (!(await env.audit.flush())) throw new Error("Recovered undo entry could not be stored yet; will retry.");
  // Same rule as stepUndo: every item of the batch is settled, whether it came back now or was already back.
  // Release 111, Trash only: an item that is not among the restored ones is no longer in Gmail (reconcile reads every
  // message still there, and settles only when all of those are back), so it is recorded as lost, never as restored.
  const back = new Set(restored);
  // For a Restore that succeeded before the crash (orphan), its own record says which messages were gone.
  const goneIds = new Set((Array.isArray(u.execution.result?.skipped) ? (u.execution.result!.skipped as { id?: unknown; reason?: unknown }[]) : []).filter((x) => x?.reason === GONE_FROM_TRASH).map((x) => String(x.id)));
  const lost = job.lane !== "safe_noise_trash" ? [] : batch.filter((i) => (u.orphan ? goneIds.has(i.messageId) : !back.has(i.messageId))).map((i) => i.messageId);
  if (lost.length > 0) await store.markItems(job.jobId, lost, "failed", { reason: LOST_REASON });
  await store.markItems(job.jobId, batch.map((i) => i.messageId).filter((id) => !lost.includes(id)), "restored", { reason: "restored (recovered)" });
  console.log(`[tidy-recover] undo ${u.execution.id.slice(0, 8)}: ${batch.length} message(s) settled as restored`);
  return "clear";
}

/** Older than this, an unknown outcome has no live caller left and may be settled by the sweep. */
const STALE_UNKNOWN_SECONDS = 15 * 60;
const STALE_UNKNOWN_PER_PASS = 20;

/**
 * Settle unknown mail executions on this account that no job is looking after any more (e.g. the two
 * UNKNOWN_NEEDS_RECONCILE rows from 2026-09-06, whose job was undone before Phase C existed). Runs from
 * the Auto Handle scheduler after each sync: metadata only, idempotent (a settled row leaves the state),
 * bounded per pass, never a repeated write. Reports counts only.
 */
export async function reconcileStaleUnknown(user: AuthenticatedUser, googleAccountId: string, deps: { list?: typeof repo.listStaleUnknownMailExecutions; reconcile?: typeof reconcileUnknown } = {}): Promise<{ checked: number; settledApplied: number; settledNotApplied: number; stillUnknown: number }> {
  const list = deps.list ?? repo.listStaleUnknownMailExecutions;
  const reconcile = deps.reconcile ?? reconcileUnknown;
  const out = { checked: 0, settledApplied: 0, settledNotApplied: 0, stillUnknown: 0 };
  const stale = await list(user, googleAccountId, STALE_UNKNOWN_SECONDS, STALE_UNKNOWN_PER_PASS);
  for (const exec of stale) {
    out.checked++;
    const r = await reconcile(user, exec.id).catch(() => ({ ok: false as const, reason: "error" }));
    if (!r.ok) { out.stillUnknown++; continue; }
    if (r.state === "SUCCEEDED") out.settledApplied++; else out.settledNotApplied++;
  }
  if (out.checked > 0) console.log(`[tidy-recover] stale unknown: checked ${out.checked}, applied ${out.settledApplied}, not applied ${out.settledNotApplied}, still unknown ${out.stillUnknown}`);
  return out;
}
