/**
 * Tidy V2 background jobs — the persistent model behind "Tidy N safely".
 *
 * The user makes ONE decision; this module owns everything after it:
 *   createJob  → snapshot the approved safe-noise ids into tidy_job_items
 *   stepJob    → take the next ≤50 pending ids, run them through the EXISTING
 *                runTidyLane (live re-gate + action engine + audit), record
 *                moved/skipped/failed per item — never more than one batch
 *   stepUndo   → walk the job's executed batches in reverse through the
 *                EXISTING undoTidyBatch, record restored per item
 * Every id, count and execution id lives in Postgres under tenant RLS, so a
 * job survives an ECS restart and never touches the container disk.
 *
 * Phase C (2026-09-22): the pump steps a job only while holding its fenced
 * lease (claim/renew/release below), and every step first runs the recovery
 * sweep (tidyRecovery.ts) so a batch whose Gmail outcome is unknown — or whose
 * process died mid-call — is settled and linked to Undo before anything else.
 *
 * The store is an interface so the job logic is unit-tested against an
 * in-memory implementation; PgTidyJobStore is the production one.
 */
import type { TidyJob } from "@xaviour/core/schemas";
import type { AuthenticatedUser } from "../identity";
import { withTenantTransaction } from "../db";
import type { GoogleAccountContext } from "../google/accountContext";
import type { PipelineEnv } from "./env";
import { gateLaneOf, runTidyLane, undoTidyBatch, type TidyLane } from "./actions";
import { GONE_FROM_TRASH } from "../actions/gmailAdapter";
import { isReviewSummary } from "./policy";
import { buildDecisionContext, decideForLane, eligibleSafeNoise } from "./tidyEligibility";
import type { IndexedMessage } from "./indexer";
import { LOST_REASON, recoverInFlight } from "./tidyRecovery";
export { LOST_REASON };

/** Batch size per pump step: 50 ids = 50 paced metadata reads + one batchModify. */
export const JOB_BATCH = 50;

export type TidyJobStatus = TidyJob["status"];
export type ItemState = "pending" | "moved" | "skipped" | "failed" | "restored";

export type JobOrigin = "manual" | "continuous" | "legacy";
export type JobOutcome = "completed" | "completed_with_issues" | "failed" | "unknown";

export interface JobRecord extends TidyJob {
  tenantId: string;
  userId: string;
  googleAccountId: string;
  lane: TidyLane;
  origin: JobOrigin;
  outcome?: JobOutcome;
}

export interface JobItem {
  messageId: string;
  seq: number;
  state: ItemState;
  reason?: string;
  auditId?: string;
  executionId?: string;
}

/** Everything the job logic needs from persistence. Counts are derived from item states by the store. */
export interface TidyJobStore {
  activeJob(): Promise<JobRecord | null>;
  latestJob(): Promise<JobRecord | null>;
  getJob(jobId: string): Promise<JobRecord | null>;
  /** `origin` is durable provenance (0018): never inferred from size or timing. */
  createJob(googleAccountId: string, messageIds: string[], origin: JobOrigin, lane?: TidyLane): Promise<JobRecord>;
  /** Next pending ids in approval order (running) — or the next restorable batch (undoing). */
  nextPending(jobId: string, limit: number): Promise<JobItem[]>;
  nextRestorable(jobId: string): Promise<{ auditId: string; items: JobItem[] } | null>;
  markItems(jobId: string, messageIds: string[], state: ItemState, extra?: { reason?: string; auditId?: string; executionId?: string }): Promise<void>;
  setStatus(jobId: string, status: TidyJobStatus, errorClass?: string): Promise<JobRecord>;
  /** Every item of a job (recovery sweep only — the normal path reads pending/restorable slices). */
  listItems(jobId: string): Promise<JobItem[]>;
  /**
   * Fenced lease (Phase C). Claim succeeds only when no live lease exists and returns a token; renew and
   * release act only while that token is still the current lease, so a late process can never extend or
   * clear a lease another process has since taken.
   */
  claimLease(jobId: string, seconds: number): Promise<string | null>;
  renewLease(jobId: string, token: string, seconds: number): Promise<string | null>;
  releaseLease(jobId: string, token: string): Promise<void>;
  /** True while `token` is still the job's current lease (the fence checked right before a Gmail write). */
  holdsLease(jobId: string, token: string): Promise<boolean>;
  /** "Undo again": put batches whose undo failed back to `moved` so nextRestorable finds them. */
  resetUndoFailures(jobId: string): Promise<void>;
  /** End-of-job retry: forward batches Gmail refused (failed, never executed) go back to pending ONCE. Returns how many. */
  resetForwardFailures(jobId: string): Promise<number>;
}

/** Public shape for the UI: counts only. `review` ⊆ `skipped`: the holds parked in Review for a decision. */
export function toPublic(j: JobRecord): TidyJob {
  return { jobId: j.jobId, status: j.status, approved: j.approved, moved: j.moved, skipped: j.skipped, review: j.review, failed: j.failed, restored: j.restored, startedAt: j.startedAt, completedAt: j.completedAt, undoneAt: j.undoneAt, ...(j.lane === "safe_noise_trash" ? { trash: true } : {}), origin: j.origin, outcome: j.outcome };
}

/**
 * How a finished job ended, from its own counts (0018). `unknownItems` = items whose execution is still
 * unresolved. A job that moved nothing and failed something FAILED; any failure or unknown is an ISSUE;
 * only a clean run is COMPLETED. Used for new rows and for the conservative historical backfill.
 */
export function outcomeOf(j: { moved: number; failed: number }, unknownItems: number): JobOutcome {
  if (unknownItems > 0) return "unknown";
  if (j.moved === 0 && j.failed > 0) return "failed";
  if (j.failed > 0) return "completed_with_issues";
  return "completed";
}

/**
 * Item reason prefixes (2026-09-06). A gate hold is recorded as "review: …" when
 * the engine was UNCERTAIN (the item now waits in Review) and "held: …" for
 * every deterministic guardrail (protected sector, record, current notice,
 * actionable, already archived). The job's `review` count is derived from it.
 */
export const HOLD_REASON = { review: "review:", held: "held:" } as const;
/** Reason prefix on a forward-failed item that already used its single end-of-job retry. */
const FORWARD_RETRY_MARK = "retried:";
export function holdReason(summary: string): string {
  return `${isReviewSummary(summary) ? HOLD_REASON.review : HOLD_REASON.held} ${summary}`.slice(0, 120);
}

/** A stored hold reason in the user's words. The stored text is the engine's English summary (policy.ts); nothing is guessed. */
export function plainHoldReason(reason: string | undefined): string {
  const r = reason ?? "";
  if (/already archived|not found/i.test(r)) return "Already out of the inbox when checked";
  if (/^review:/.test(r)) return "Xaviour wasn't sure — waiting in Review";
  if (/Actionable/.test(r)) return "Needs you — never archived";
  const fam = /Protected \(([^)]+)\)/.exec(r)?.[1] ?? "";
  if (fam === "record_belongs_in_reference") return "A record: invoice, receipt or contract";
  if (fam === "sector:finance") return "Bank or payment message";
  if (fam === "security_account" || fam === "sector:government_legal") return "Security, account or official message";
  if (fam === "sector:travel") return "Booking or ticket";
  if (fam === "conversation" || fam === "your_thread") return "A conversation you took part in";
  if (fam.startsWith("status_") || fam === "upcoming_event") return "Still current";
  if (fam === "user_rule") return "Kept by your rule";
  if (/^held:/.test(r)) return "Kept back by a safety check";
  if (/^retried:|failed/i.test(r)) return "Gmail refused the change";
  return "Kept back";
}

export interface HeldItem { messageId: string; kind: "review" | "held" | "failed"; reason: string; sender?: string; subject?: string }
export const HELD_ITEMS_MAX = 200;
/**
 * The messages a job kept back, each with its stored reason in plain words. Sender and subject are joined from the
 * in-memory index at read time (never written to the job tables). Store-agnostic; capped so the list stays readable.
 */
export async function heldItems(store: TidyJobStore, jobId: string, index: Pick<IndexedMessage, "id" | "fromName" | "fromEmail" | "subject">[]): Promise<HeldItem[]> {
  const job = await store.getJob(jobId);
  if (!job) return [];
  const byId = new Map(index.map((m) => [m.id, m]));
  return (await store.listItems(jobId))
    .filter((i) => i.state === "skipped" || i.state === "failed")
    .slice(0, HELD_ITEMS_MAX)
    .map((i) => { const m = byId.get(i.messageId); return { messageId: i.messageId, kind: i.state === "failed" ? "failed" as const : (i.reason ?? "").startsWith(HOLD_REASON.review) ? "review" as const : "held" as const, reason: plainHoldReason(i.reason), sender: m ? (m.fromName || m.fromEmail) : undefined, subject: m?.subject }; });
}

/* ── Job logic (store-agnostic) ─────────────────────────────────────────── */

/**
 * Start a job for the CURRENT safe-noise set — the SAME eligibility predicate
 * as the Tidy card (tidyEligibility.ts: engine rates HIGH right now), so the
 * number approved is the number the gate can move. Refuses when a job is
 * already active for this account — the UI shows that job instead.
 */
export async function startJob(store: TidyJobStore, env: PipelineEnv, googleAccountId: string, lane: "safe_noise" | "safe_noise_trash" = "safe_noise"): Promise<JobRecord> {
  const active = await store.activeJob();
  if (active) return active;
  const index = env.index.getIndexedMessages();
  const ids = eligibleSafeNoise(index, buildDecisionContext(index, { prefs: env.prefs, profiles: env.profiles }))
    .map(({ m }) => m)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt)) // oldest first: the least likely to change
    .map((m) => m.id);
  if (ids.length === 0) throw new Error("Nothing safe to tidy right now.");
  return store.createJob(googleAccountId, ids, "manual", lane);
}

/** An approved selection is one gate batch at most (2026-10-31 pilot). */
export const MAX_SELECTION = 50;
const MESSAGE_ID_RE = /^[0-9a-f]{8,24}$/;
/** A refused selection with the HTTP status the API answers with (409: a tidy is running; 400: nothing to do with these ids). */
export class TidySelectionError extends Error {
  readonly status: 400 | 409;
  readonly code: "tidy_running" | "invalid_selection" | "nothing_eligible";
  constructor(message: string, status: 400 | 409, code: TidySelectionError["code"]) { super(message); this.status = status; this.code = code; }
}

/**
 * Approved selection (2026-10-31): a job over EXACTLY the message ids the user approved, nothing added. Each id must
 * be in the index, in the inbox, not the user's own mail, and rated HIGH safe noise by the same engine right now; the
 * Gmail category is NOT required (a high-confidence low-priority notification may enter, where startJob takes only
 * promotions, newsletters and expired codes). Everything else is rejected with its reason and never enters the job.
 * The job then runs the unchanged path: live re-gate per batch, archive + Xaviour/Tidy-7d, audit, receipts, Undo.
 * Lane "reference" (2026-10-31): the same, judged by the engine for the Reference lane (receipts, confirmations, settled
 * records) and filed under Xaviour/Reference; protected, actionable and uncertain messages are refused exactly as above.
 */
export async function startSelectedJob(store: TidyJobStore, env: PipelineEnv, googleAccountId: string, selection: string[], lane: TidyLane = "safe_noise"): Promise<{ job: JobRecord; rejected: { id: string; reason: string }[] }> {
  const unique = [...new Set(selection)];
  if (unique.length === 0 || unique.length > MAX_SELECTION) throw new TidySelectionError(`Select between 1 and ${MAX_SELECTION} messages.`, 400, "invalid_selection");
  if (unique.some((id) => !MESSAGE_ID_RE.test(id))) throw new TidySelectionError("Invalid message id.", 400, "invalid_selection");
  if (await store.activeJob()) throw new TidySelectionError("A tidy is already running; wait for it to finish.", 409, "tidy_running");
  const index = env.index.getIndexedMessages();
  const byId = new Map(index.map((m) => [m.id, m]));
  const dc = buildDecisionContext(index, { prefs: env.prefs, profiles: env.profiles });
  const accepted: string[] = [];
  const rejected: { id: string; reason: string }[] = [];
  for (const id of unique) {
    const m = byId.get(id);
    if (!m) { rejected.push({ id, reason: "not in the mailbox index" }); continue; }
    if (!m.inInbox) { rejected.push({ id, reason: "not in the inbox" }); continue; }
    if (m.sentByMe) { rejected.push({ id, reason: "your own mail" }); continue; }
    const d = decideForLane(m, dc, gateLaneOf(lane));
    if (d.confidence !== "high") { rejected.push({ id, reason: holdReason(d.summary) }); continue; }
    accepted.push(id);
  }
  if (accepted.length === 0) throw new TidySelectionError("None of the selected messages is safe to tidy right now.", 400, "nothing_eligible");
  return { job: await store.createJob(googleAccountId, accepted, "manual", lane), rejected };
}

/**
 * Continuous Tidy ("Keep my inbox tidy", 2026-09-06): the SAME predicate over a
 * handful of newly indexed ids. Only HIGH safe noise is snapshotted — uncertain
 * and protected arrivals are left untouched, exactly like a clean-up. Returns
 * null when nothing qualifies or a job is already active (the next sync retries).
 */
export async function startContinuousJob(store: TidyJobStore, env: PipelineEnv, googleAccountId: string, newIds: string[]): Promise<JobRecord | null> {
  if (newIds.length === 0) return null;
  if (await store.activeJob()) return null;
  const index = env.index.getIndexedMessages();
  const fresh = new Set(newIds);
  const ids = eligibleSafeNoise(index.filter((m) => fresh.has(m.id)), buildDecisionContext(index, { prefs: env.prefs, profiles: env.profiles })).map(({ m }) => m.id);
  if (ids.length === 0) return null;
  return store.createJob(googleAccountId, ids, "continuous");
}

/** `retry`: a transient undo failure was parked for ONE retry after the pump's error wait. */
export type StepOutcome = "advanced" | "complete" | "idle" | "retry";

/** The engine entry points a step uses — injectable so tests never touch Gmail. */
export interface StepDeps {
  lane: typeof runTidyLane; undo: typeof undoTidyBatch; recover: typeof recoverInFlight;
  /** Fence: false once this step no longer holds the job's lease — then it must not start a Gmail write. */
  stillOwner?: () => Promise<boolean>;
}
const REAL_DEPS: StepDeps = { lane: runTidyLane, undo: undoTidyBatch, recover: recoverInFlight };
/** Thrown (and handled by the pump as a quiet retry) when the lease was lost before a write began. */
export class LeaseLostError extends Error { name = "LeaseLostError"; }

/**
 * ONE batch of a running job. Gate + write go through runTidyLane unchanged:
 * ids the gate no longer rates HIGH come back as skipped (never retried);
 * a Gmail failure after the client's own retries marks the batch failed and
 * the job carries on with the next one.
 */
export async function stepJob(store: TidyJobStore, ctx: GoogleAccountContext, env: PipelineEnv, jobId: string, deps: StepDeps = REAL_DEPS): Promise<StepOutcome> {
  const job = await store.getJob(jobId);
  if (!job || job.status !== "running") return "idle";
  // Settle anything an earlier step left unknown BEFORE picking ids: re-running them first would find them
  // "already archived", skip them, and leave them outside Undo. A live call elsewhere means wait.
  if ((await deps.recover(store, env, job)) === "wait") return "retry";
  const batch = await store.nextPending(jobId, JOB_BATCH);
  if (batch.length === 0) {
    // One clean-up, one click (2026-09-06): batches Gmail refused mid-run get ONE more pass at the end,
    // after the pump's back-off, instead of asking the user to start again. A second refusal stays failed.
    if ((await store.resetForwardFailures(jobId)) > 0) return "retry";
    await store.setStatus(jobId, "complete");
    return "complete";
  }
  const ids = batch.map((b) => b.messageId);
  if (deps.stillOwner && !(await deps.stillOwner())) throw new LeaseLostError("Tidy job lease lost before the batch started.");
  // Release 111, structural: only a cleanup the user started and approved may move mail to Trash. A continuous or
  // Auto Handle job can never carry that lane (none creates one today); if one ever did, it stops here, unmoved.
  if (job.lane === "safe_noise_trash" && job.origin !== "manual") throw new Error("Refused: only a cleanup the user approved may move mail to Trash.");
  try {
    const entry = await deps.lane(ctx, env, { lane: job.lane, ids, requestedBy: "user", userConfirmed: true, note: `Tidy job ${jobId}` });
    // The audit row first, then the items that point at it. A failed save is retried by the log; the item
    // still records the execution id, which is all Undo strictly needs.
    if (!(await env.audit.flush())) console.warn(`[tidy-job] audit row for ${entry.auditId} not yet durable — item keeps the execution id`);
    const moved = new Set(entry.executedIds);
    const skipped = entry.skippedIds.map((s) => s.id);
    if (moved.size > 0) await store.markItems(jobId, [...moved], "moved", { auditId: entry.auditId, executionId: entry.executionId });
    // One write per distinct hold reason (was one per item): a hold-heavy batch is a handful of statements.
    const byReason = new Map<string, string[]>();
    for (const s of entry.skippedIds) { const r = holdReason(s.reason); byReason.set(r, [...(byReason.get(r) ?? []), s.id]); }
    for (const [reason, held] of byReason) await store.markItems(jobId, held, "skipped", { reason });
    // Anything neither executed nor explicitly skipped (defensive): count as skipped, not lost.
    const rest = ids.filter((id) => !moved.has(id) && !skipped.includes(id));
    if (rest.length > 0) await store.markItems(jobId, rest, "skipped", { reason: `${HOLD_REASON.held} not reported by the gate` });
  } catch (e) {
    const cls = e instanceof Error ? e.name : "Error";
    // Engine/gate refusals carry our own reason text (no mail content); Gmail errors are already structured.
    console.warn(`[tidy-job] batch of ${ids.length} failed (${cls}: ${e instanceof Error ? e.message.slice(0, 160) : ""}) — recorded, job continues`);
    const retried = batch.some((b) => (b.reason ?? "").startsWith(FORWARD_RETRY_MARK));
    await store.markItems(jobId, ids, "failed", { reason: retried ? `${FORWARD_RETRY_MARK} ${cls}` : cls });
    await store.setStatus(jobId, "running", cls);
  }
  return "advanced";
}

/** Flip a complete job into undoing; the pump then restores batch by batch. */
export async function requestUndo(store: TidyJobStore, jobId: string): Promise<JobRecord> {
  const job = await store.getJob(jobId);
  if (!job) throw new Error("Tidy job not found.");
  // "Undo again": a job whose undo left batches unrestored (Gmail refused) can be retried.
  if (job.status === "undone") {
    if (job.moved <= job.restored) throw new Error("Everything from this tidy is already back in your inbox.");
    await store.resetUndoFailures(jobId);
    return store.setStatus(jobId, "undoing");
  }
  if (job.status !== "complete" && job.status !== "cancelled") throw new Error("Only a finished tidy can be undone.");
  return store.setStatus(jobId, "undoing");
}

/** Item reason prefix marking an undo batch that already used its single retry. */
const RETRY_MARK = "undo retry:";

/** ONE restored batch of an undoing job, via the existing engine inverse. */
export async function stepUndo(store: TidyJobStore, ctx: GoogleAccountContext, env: PipelineEnv, jobId: string, deps: StepDeps = REAL_DEPS): Promise<StepOutcome> {
  const job = await store.getJob(jobId);
  if (!job || job.status !== "undoing") return "idle";
  if ((await deps.recover(store, env, job)) === "wait") return "retry";
  const next = await store.nextRestorable(jobId);
  if (!next) {
    await store.setStatus(jobId, "undone");
    return "complete";
  }
  const ids = next.items.map((i) => i.messageId);
  if (deps.stillOwner && !(await deps.stillOwner())) throw new LeaseLostError("Tidy job lease lost before the undo batch started.");
  try {
    const executionId = next.items.find((i) => i.executionId)?.executionId;
    const entry = await deps.undo(ctx, env, { auditId: next.auditId, executionId, requestedBy: "user", userConfirmed: true, note: `Undo tidy job ${jobId}` });
    await env.audit.flush();
    const restored = new Set(entry.executedIds);
    // Messages that vanished or were already back stay "moved" in history but never block the undo.
    await store.markItems(jobId, ids.filter((id) => restored.has(id)), "restored", { reason: "restored" });
    const rest = ids.filter((id) => !restored.has(id));
    // Release 111: mail Gmail deleted from Trash did not come back, so it is never counted as restored; the page
    // says how many could not be restored. Anything else not executed was already back in the inbox.
    const lost = new Set(entry.skippedIds.filter((x) => x.reason === GONE_FROM_TRASH).map((x) => x.id));
    const gone = rest.filter((id) => !lost.has(id)), deleted = rest.filter((id) => lost.has(id));
    if (gone.length > 0) await store.markItems(jobId, gone, "restored", { reason: "no longer in the mailbox" });
    if (deleted.length > 0) await store.markItems(jobId, deleted, "failed", { reason: LOST_REASON });
  } catch (e) {
    const cls = e instanceof Error ? e.name : "Error";
    const why = e instanceof Error ? e.message.slice(0, 160) : ""; // engine/gate reasons are our own text; Gmail errors are structured
    // ONE retry (2026-09-06): a batch Gmail/the engine refused is parked as "moved" with a retry marker so the
    // pump comes back to it after its 60 s error wait. A second failure marks it unresolved — never a loop.
    const firstAttempt = next.items.every((i) => !(i.reason ?? "").startsWith(RETRY_MARK));
    if (firstAttempt) {
      console.warn(`[tidy-job] undo batch of ${ids.length} failed (${cls}: ${why}) — will retry once after back-off`);
      await store.markItems(jobId, ids, "moved", { reason: `${RETRY_MARK} ${cls}` });
      await store.setStatus(jobId, "undoing", cls);
      return "retry";
    }
    console.warn(`[tidy-job] undo batch of ${ids.length} failed again (${cls}: ${why}) — recorded as unresolved, undo continues`);
    await store.markItems(jobId, ids, "failed", { reason: `undo: ${cls}` });
    await store.setStatus(jobId, "undoing", cls);
  }
  return "advanced";
}

/* ── Postgres store ─────────────────────────────────────────────────────── */

type Row = Record<string, unknown>;
const ts = (v: unknown): string | undefined => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : undefined);

function toJob(r: Row): JobRecord {
  return {
    jobId: String(r.id), tenantId: String(r.tenant_id), userId: String(r.user_id), googleAccountId: String(r.google_account_id),
    lane: r.lane === "reference" ? "reference" : r.lane === "safe_noise_trash" ? "safe_noise_trash" : "safe_noise", status: r.status as TidyJobStatus,
    origin: (r.origin as JobOrigin | undefined) ?? "legacy", outcome: (r.outcome as JobOutcome | null | undefined) ?? undefined,
    approved: Number(r.approved_count), moved: Number(r.moved), skipped: Number(r.skipped), review: Number(r.review_count ?? 0), failed: Number(r.failed), restored: Number(r.restored),
    startedAt: ts(r.created_at) ?? new Date(0).toISOString(), completedAt: ts(r.completed_at), undoneAt: ts(r.undone_at),
  };
}

// `review_count` is derived from the items (no schema change): skipped rows whose reason carries the review marker.
const JOB_COLS = `id, tenant_id, user_id, google_account_id, lane, status, approved_count, moved, skipped, failed, restored, created_at, completed_at, undone_at, origin, outcome,
  (SELECT count(*) FROM tidy_job_items i WHERE i.job_id = tidy_jobs.id AND i.state = 'skipped' AND i.reason LIKE 'review:%') AS review_count`;

export class PgTidyJobStore implements TidyJobStore {
  private user: AuthenticatedUser;
  constructor(user: AuthenticatedUser) { this.user = user; }
  private tx<T>(fn: Parameters<typeof withTenantTransaction<T>>[1]): Promise<T> { return withTenantTransaction(this.user, fn); }

  activeJob() {
    return this.tx(async ({ client, userId }) => {
      const r = await client.query(`SELECT ${JOB_COLS} FROM tidy_jobs WHERE user_id=$1 AND status IN ('running','undoing') ORDER BY created_at DESC LIMIT 1`, [userId]);
      return r.rows[0] ? toJob(r.rows[0]) : null;
    });
  }
  latestJob() {
    return this.tx(async ({ client, userId }) => {
      const r = await client.query(`SELECT ${JOB_COLS} FROM tidy_jobs WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [userId]);
      return r.rows[0] ? toJob(r.rows[0]) : null;
    });
  }
  getJob(jobId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) return Promise.resolve(null);
    return this.tx(async ({ client, userId }) => {
      const r = await client.query(`SELECT ${JOB_COLS} FROM tidy_jobs WHERE id=$1 AND user_id=$2`, [jobId, userId]);
      return r.rows[0] ? toJob(r.rows[0]) : null;
    });
  }
  createJob(googleAccountId: string, messageIds: string[], origin: JobOrigin, lane: TidyLane = "safe_noise") {
    return this.tx(async ({ client, tenantId, userId }) => {
      const r = await client.query(
        `INSERT INTO tidy_jobs (tenant_id, user_id, google_account_id, approved_count, origin, lane) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${JOB_COLS}`,
        [tenantId, userId, googleAccountId, messageIds.length, origin, lane],
      );
      const job = toJob(r.rows[0] as Row);
      // Multi-row inserts in chunks of 500: 1,300 ids = 3 statements, not 1,300 round trips.
      // Placeholders are numbered PER CHUNK ($3.. after tenant/job) — the parameter list is per statement.
      for (let start = 0; start < messageIds.length; start += 500) {
        const chunk = messageIds.slice(start, start + 500);
        const values = chunk.map((_, k) => `($1,$2,$${3 + k * 2},$${4 + k * 2})`).join(",");
        const params: unknown[] = [tenantId, job.jobId];
        chunk.forEach((id, k) => params.push(id, start + k));
        await client.query(`INSERT INTO tidy_job_items (tenant_id, job_id, message_id, seq) VALUES ${values}`, params);
      }
      return job;
    });
  }
  nextPending(jobId: string, limit: number) {
    return this.tx(async ({ client }) => {
      const r = await client.query(`SELECT message_id, seq, state, reason FROM tidy_job_items WHERE job_id=$1 AND state='pending' ORDER BY seq LIMIT $2`, [jobId, limit]);
      return r.rows.map((x) => ({ messageId: String(x.message_id), seq: Number(x.seq), state: "pending" as const, reason: x.reason ? String(x.reason) : undefined }));
    });
  }
  nextRestorable(jobId: string) {
    return this.tx(async ({ client }) => {
      // Latest executed batch first — reverse order, one audit id at a time.
      const a = await client.query(`SELECT audit_id FROM tidy_job_items WHERE job_id=$1 AND state='moved' AND audit_id IS NOT NULL ORDER BY seq DESC LIMIT 1`, [jobId]);
      const auditId = a.rows[0]?.audit_id as string | undefined;
      if (!auditId) return null;
      const r = await client.query(`SELECT message_id, seq, state, reason, execution_id FROM tidy_job_items WHERE job_id=$1 AND state='moved' AND audit_id=$2 ORDER BY seq`, [jobId, auditId]);
      return { auditId, items: r.rows.map((x) => ({ messageId: String(x.message_id), seq: Number(x.seq), state: "moved" as const, reason: x.reason ? String(x.reason) : undefined, executionId: x.execution_id ? String(x.execution_id) : undefined })) };
    });
  }
  markItems(jobId: string, messageIds: string[], state: ItemState, extra: { reason?: string; auditId?: string; executionId?: string } = {}) {
    if (messageIds.length === 0) return Promise.resolve();
    return this.tx(async ({ client }) => {
      await client.query(
        `UPDATE tidy_job_items SET state=$3, reason=COALESCE($4, reason), audit_id=COALESCE($5, audit_id), execution_id=COALESCE($6, execution_id), updated_at=now()
         WHERE job_id=$1 AND message_id = ANY($2)
           -- a message a write really moved is never downgraded to "skipped" by a later gate pass (Phase C)
           AND NOT ($3 = 'skipped' AND state IN ('moved','restored'))`,
        [jobId, messageIds, state, extra.reason ?? null, extra.auditId ?? null, extra.executionId ?? null],
      );
      await client.query(
        `UPDATE tidy_jobs SET
           moved=(SELECT count(*) FROM tidy_job_items WHERE job_id=$1 AND (state IN ('moved','restored') OR (state='failed' AND audit_id IS NOT NULL))),
           skipped=(SELECT count(*) FROM tidy_job_items WHERE job_id=$1 AND state='skipped'),
           failed=(SELECT count(*) FROM tidy_job_items WHERE job_id=$1 AND state='failed'),
           restored=(SELECT count(*) FROM tidy_job_items WHERE job_id=$1 AND state='restored'),
           updated_at=now()
         WHERE id=$1`, [jobId]);
    });
  }
  setStatus(jobId: string, status: TidyJobStatus, errorClass?: string) {
    return this.tx(async ({ client }) => {
      const r = await client.query(
        `UPDATE tidy_jobs SET status=$2, last_error_class=COALESCE($3, last_error_class),
           completed_at=CASE WHEN $2 IN ('complete','cancelled') AND completed_at IS NULL THEN now() ELSE completed_at END,
           undone_at=CASE WHEN $2='undone' THEN now() ELSE undone_at END, updated_at=now()
         WHERE id=$1 RETURNING ${JOB_COLS}`, [jobId, status, errorClass ?? null]);
      const job = toJob(r.rows[0] as Row);
      // A finished job records how it ended, from its items and their executions (0018). Never plain "completed"
      // with failed or unresolved items; recomputed on every finish so undo/retry keep it truthful.
      if (status === "complete" || status === "cancelled" || status === "undone") {
        const u = await client.query(
          `SELECT count(*)::int AS n FROM tidy_job_items i JOIN action_executions e ON e.tenant_id=i.tenant_id AND e.id=i.execution_id
           WHERE i.job_id=$1 AND e.state IN ('UNKNOWN_NEEDS_RECONCILE','EXTERNAL_STARTED')`, [jobId]);
        const outcome = outcomeOf(job, Number(u.rows[0]?.n ?? 0));
        await client.query(`UPDATE tidy_jobs SET outcome=$2, updated_at=now() WHERE id=$1`, [jobId, outcome]);
        job.outcome = outcome;
      }
      return job;
    });
  }
  listItems(jobId: string) {
    return this.tx(async ({ client }) => {
      const r = await client.query(`SELECT message_id, seq, state, reason, audit_id, execution_id FROM tidy_job_items WHERE job_id=$1 ORDER BY seq`, [jobId]);
      return r.rows.map((x) => ({ messageId: String(x.message_id), seq: Number(x.seq), state: x.state as ItemState, reason: x.reason ? String(x.reason) : undefined, auditId: x.audit_id ? String(x.audit_id) : undefined, executionId: x.execution_id ? String(x.execution_id) : undefined }));
    });
  }
  // One UPDATE decides the winner: a lease that is null or expired can be taken, a live one cannot. The token
  // is the new lease_until itself (text, microsecond precision), compared back as a timestamptz.
  claimLease(jobId: string, seconds: number) {
    return this.tx(async ({ client }) => {
      const r = await client.query(`UPDATE tidy_jobs SET lease_until=clock_timestamp() + make_interval(secs => $2), updated_at=now() WHERE id=$1 AND (lease_until IS NULL OR lease_until < now()) RETURNING lease_until::text AS token`, [jobId, seconds]);
      return r.rows[0] ? String(r.rows[0].token) : null;
    });
  }
  renewLease(jobId: string, token: string, seconds: number) {
    return this.tx(async ({ client }) => {
      const r = await client.query(`UPDATE tidy_jobs SET lease_until=clock_timestamp() + make_interval(secs => $3) WHERE id=$1 AND lease_until = $2::timestamptz RETURNING lease_until::text AS token`, [jobId, token, seconds]);
      return r.rows[0] ? String(r.rows[0].token) : null;
    });
  }
  holdsLease(jobId: string, token: string) {
    return this.tx(async ({ client }) => {
      const r = await client.query(`SELECT 1 FROM tidy_jobs WHERE id=$1 AND lease_until = $2::timestamptz AND lease_until > now()`, [jobId, token]);
      return (r.rowCount ?? 0) === 1;
    });
  }
  releaseLease(jobId: string, token: string) {
    return this.tx(async ({ client }) => { await client.query(`UPDATE tidy_jobs SET lease_until=NULL, updated_at=now() WHERE id=$1 AND lease_until = $2::timestamptz`, [jobId, token]); });
  }
  resetForwardFailures(jobId: string) {
    return this.tx(async ({ client }) => {
      // Forward failures only (no audit_id = nothing was executed), and only those that have not been retried yet.
      const r = await client.query(`UPDATE tidy_job_items SET state='pending', reason='retried: ' || COALESCE(reason, ''), updated_at=now() WHERE job_id=$1 AND state='failed' AND audit_id IS NULL AND (reason IS NULL OR reason NOT LIKE 'retried:%')`, [jobId]);
      if ((r.rowCount ?? 0) > 0) await client.query(`UPDATE tidy_jobs SET failed=(SELECT count(*) FROM tidy_job_items WHERE job_id=$1 AND state='failed'), updated_at=now() WHERE id=$1`, [jobId]);
      return r.rowCount ?? 0;
    });
  }
  resetUndoFailures(jobId: string) {
    return this.tx(async ({ client }) => {
      await client.query(`UPDATE tidy_job_items SET state='moved', reason=NULL, updated_at=now() WHERE job_id=$1 AND audit_id IS NOT NULL AND (state='failed' OR (state='moved' AND reason LIKE 'undo retry:%'))`, [jobId]);
      await client.query(`UPDATE tidy_jobs SET failed=(SELECT count(*) FROM tidy_job_items WHERE job_id=$1 AND state='failed'), updated_at=now() WHERE id=$1`, [jobId]);
    });
  }
}
