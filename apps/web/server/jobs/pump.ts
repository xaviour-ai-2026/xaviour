/**
 * In-process job pump (Tidy V2, Option A). ONE loop per Node process drains
 * every active tidy job one batch at a time, so the user never keeps a tab
 * open and Gmail never sees more than one Tidy batch in flight per process.
 *
 *   kick(user)   → after a job is created / undo requested / any data request:
 *                  make sure the loop is running and this user's job is known
 *   resumeAll()  → at server boot (instrumentation.ts): ask tidy_resumable_jobs()
 *                  (routing ids only) and re-adopt every job an earlier task left running
 *
 * Everything the loop needs is re-derived per batch from Postgres (job state)
 * and the vault (Google context), under the job owner's tenant RLS via a
 * synthetic AuthenticatedUser — the pump has no authority of its own beyond
 * what the user's stored confirmation already granted to that job.
 *
 * Quota courtesy: while a sync is running for the same user the pump waits,
 * so the interactive path keeps Gmail's per-user budget.
 *
 * Cross-process safety (Phase C, 2026-09-22): the loop is one per process, but
 * two ECS tasks (a rolling deploy, a scale-out) each run one. A step therefore
 * runs only while holding the job's fenced lease in tidy_jobs.lease_until,
 * renewed by a heartbeat and released only if it is still ours.
 */
import type { AuthenticatedUser } from "../identity";
import { getAppPool } from "../db";
import { resolveDefaultAccountContext } from "../google/accountContext";
import { getPipelineEnv } from "../pipeline/env";
import { LeaseLostError, PgTidyJobStore, stepJob, stepUndo, type StepDeps, type TidyJobStore } from "../pipeline/tidyJobs";
import { runTidyLane, undoTidyBatch } from "../pipeline/actions";
import { recoverInFlight } from "../pipeline/tidyRecovery";
import { isSyncInFlight } from "../pipeline/store";
import { runOutsideRequest } from "../i18n/context";

const PAUSE_MS = 5_000;      // between batches: ~100 reads + 1 modify per batch, then breathe (2026-09-05: 1.5 s starved the sync)
const SYNC_WAIT_MS = 3_000;  // while the user's sync holds the quota
const ERROR_WAIT_MS = 60_000; // after a batch failure: let a rate-limit window pass (30 → 60 s, 2026-09-05)
const LEASE_SECONDS = 120;    // a dead process's claim frees itself after this
const HEARTBEAT_MS = 30_000;  // a live step renews well inside the lease
const MAX_HOLD_MS = 15 * 60_000; // a step hung longer than this (stuck socket) stops renewing, so another task can take over

interface Owner { tenantId: string; userId: string }
type Sleeper = (ms: number) => Promise<void>;

/** Module-global across Next's per-route module copies. */
const g = globalThis as { __xaviourPump?: PumpState };
interface PumpState { owners: Map<string, Owner>; running: boolean; sleep: Sleeper }
const state: PumpState = (g.__xaviourPump ??= { owners: new Map(), running: false, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });

const key = (o: Owner) => `${o.tenantId}|${o.userId}`;
const asUser = (o: Owner): AuthenticatedUser => ({ tenantId: o.tenantId, userId: o.userId, sessionId: "job-pump" });

/** Register an owner and make sure the loop runs. Cheap to call on every request. */
export function kick(owner: Owner): void {
  state.owners.set(key(owner), { tenantId: owner.tenantId, userId: owner.userId });
  if (!state.running) {
    state.running = true;
    // One loop serves every owner: detach it from the kicking request's language scope (server/i18n/context.ts).
    void runOutsideRequest(() => drain()).finally(() => { state.running = false; });
  }
}

/**
 * Boot: adopt every job still running/undoing. RLS is fail-closed without a
 * tenant context, so discovery goes through tidy_resumable_jobs() — a
 * SECURITY DEFINER helper that returns routing ids only (tenant, user,
 * account, job). Every read/write after this happens inside that tenant's own
 * context via withTenantTransaction; xaviour_app never bypasses RLS.
 */
export async function resumeAll(): Promise<number> {
  try {
    const r = await getAppPool().query(`SELECT tenant_id, user_id FROM tidy_resumable_jobs()`);
    const seen = new Set<string>();
    for (const row of r.rows) {
      const owner = { tenantId: String(row.tenant_id), userId: String(row.user_id) };
      if (seen.has(key(owner))) continue;
      seen.add(key(owner));
      kick(owner);
    }
    if (seen.size > 0) console.log(`[pump] resumed ${seen.size} tidy job owner(s) after start-up`);
    return seen.size;
  } catch (e) {
    console.error(`[pump] resume failed: ${e instanceof Error ? e.name : typeof e}`);
    return 0;
  }
}

/** Process ONE batch for one owner. Returns false when that owner has no active job. */
async function stepOwner(owner: Owner): Promise<boolean> {
  const user = asUser(owner);
  const store = new PgTidyJobStore(user);
  const job = await store.activeJob();
  if (!job) return false;
  if (isSyncInFlight(user)) { await state.sleep(SYNC_WAIT_MS); return true; }
  const ctx = await resolveDefaultAccountContext(user);
  if (!ctx || ctx.account.id !== job.googleAccountId) {
    // Disconnected / reconnected to another account: the job cannot continue safely.
    await store.setStatus(job.jobId, job.status === "undoing" ? "undone" : "cancelled", "NoGoogleContext");
    return false;
  }
  const env = await getPipelineEnv(user, ctx.account.id);
  // Exactly one stepper per job across processes: a live lease elsewhere means wait and re-read.
  const token = await store.claimLease(job.jobId, LEASE_SECONDS);
  if (!token) { await state.sleep(PAUSE_MS); return true; }
  const lease = holdLease(store, job.jobId, token);
  const before = job.failed;
  let outcome: Awaited<ReturnType<typeof stepJob>>;
  const deps: StepDeps = { lane: runTidyLane, undo: undoTidyBatch, recover: recoverInFlight, stillOwner: lease.held };
  try {
    outcome = job.status === "undoing" ? await stepUndo(store, ctx, env, job.jobId, deps) : await stepJob(store, ctx, env, job.jobId, deps);
  } catch (e) {
    if (!(e instanceof LeaseLostError)) throw e;
    console.warn("[pump] lease lost before a write — another task owns this job now");
    return true;
  } finally {
    await lease.release();
  }
  if (outcome === "complete" || outcome === "idle") return false;
  const after = (await store.getJob(job.jobId))?.failed ?? before;
  // Error wait after a failed batch, or before the single retry of a parked undo batch.
  await state.sleep(outcome === "retry" || after > before ? ERROR_WAIT_MS : PAUSE_MS);
  return true;
}

/**
 * Keep a claimed lease alive while a step runs. Renewals are chained so a release never races one; a lost
 * lease (someone took it after an outage) is logged and simply not renewed or released again.
 */
function holdLease(store: TidyJobStore, jobId: string, token: string): { release: () => Promise<void>; held: () => Promise<boolean> } {
  let current: string | null = token;
  let chain: Promise<void> = Promise.resolve();
  const started = Date.now();
  const timer = setInterval(() => {
    chain = chain.then(async () => {
      if (!current) return;
      if (Date.now() - started > MAX_HOLD_MS) { console.warn("[pump] step exceeded its maximum hold — letting the lease lapse"); clearInterval(timer); return; }
      const next = await store.renewLease(jobId, current, LEASE_SECONDS).catch(() => current); // transient DB error: keep trying
      if (!next) console.warn("[pump] job lease lost to another process — this step will not renew it");
      current = next;
    });
  }, HEARTBEAT_MS);
  timer.unref?.();
  return {
    held: async () => { await chain; return current !== null && store.holdsLease(jobId, current).catch(() => false); },
    release: async () => {
      clearInterval(timer);
      await chain;
      if (current) await store.releaseLease(jobId, current).catch(() => undefined);
    },
  };
}

/** Round-robin over owners until none has an active job. */
async function drain(): Promise<void> {
  while (state.owners.size > 0) {
    for (const [k, owner] of [...state.owners]) {
      let more = false;
      try {
        more = await stepOwner(owner);
      } catch (e) {
        console.error(`[pump] step failed for a job owner: ${e instanceof Error ? e.name : typeof e}: ${e instanceof Error ? e.message.slice(0, 200) : ""}`);
        await state.sleep(ERROR_WAIT_MS);
        more = true; // keep the owner; the next pass re-reads the job from Postgres
      }
      if (!more) state.owners.delete(k);
    }
  }
}

/** Test seam: swap the sleeper and read the owner set. */
export const pumpInternals = { state, stepOwner };
