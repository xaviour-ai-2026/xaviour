/**
 * Tidy API surface for /api/data — split out of store.ts (size ceiling).
 *   V2: tidyStartJob / tidyJobStatus / tidyUndoJob — ONE decision → Postgres job → pump
 *   History: tidyUndo (per batch) / tidyHistory — unchanged behaviour
 * Everything mutating goes through server/pipeline/actions (engine-backed).
 */
import type { TidyHistoryEntry, TidyJob } from "@xaviour/core/schemas";
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import type { PipelineEnv } from "./env";
import { envForUser } from "./store";
import { tr } from "../i18n/context";

const toHistory = (a: import("./actions").AuditEntry): TidyHistoryEntry => ({
  auditId: a.auditId, at: a.at,
  action: a.action === "quarantineSafeNoise" || a.action === "trashSafeNoise" ? tr().engine.tidyHistory.tidiedNoise : a.action === "archiveReference" ? tr().engine.tidyHistory.filedReference : tr().engine.tidyHistory.undo,
  itemCount: a.executedIds.length, undoneAt: a.undoneAt, undoOfAuditId: a.undoOfAuditId, note: a.note,
});

/* ---------------- Tidy V2: ONE decision → background job (Postgres-backed, pump-driven) ---------------- */

/** "Tidy N safely" confirmed: snapshot the current safe set into a job and wake the pump. */
export async function tidyStartJob(user: AuthenticatedUser, ctx: GoogleAccountContext, trash = false): Promise<TidyJob> {
  const env = envForUser(user);
  const jobs = await import("./tidyJobs");
  // trash (release 110): the same safe set, moved to Gmail's Trash instead of the Tidy label; Undo restores it.
  const job = await jobs.startJob(new jobs.PgTidyJobStore(user), env, ctx.account.id, trash ? "safe_noise_trash" : "safe_noise");
  (await import("../jobs/pump")).kick(user);
  return jobs.toPublic(job);
}

/** An approved selection of ≤50 message ids: a job over exactly the eligible ones, rejections returned with reasons. */
export async function tidyStartSelected(user: AuthenticatedUser, ctx: GoogleAccountContext, ids: string[], lane: "safe_noise" | "reference" = "safe_noise"): Promise<{ job: TidyJob; rejected: { id: string; reason: string }[] }> {
  const env = envForUser(user);
  const jobs = await import("./tidyJobs");
  const { job, rejected } = await jobs.startSelectedJob(new jobs.PgTidyJobStore(user), env, ctx.account.id, ids, lane);
  (await import("../jobs/pump")).kick(user);
  return { job: jobs.toPublic(job), rejected };
}

/** Lightweight status for the progress card / global chip: the active job, else the latest one. */
export async function tidyJobStatus(user: AuthenticatedUser): Promise<TidyJob | null> {
  const jobs = await import("./tidyJobs");
  const store = new jobs.PgTidyJobStore(user);
  const job = (await store.activeJob()) ?? (await store.latestJob());
  if (job && (job.status === "running" || job.status === "undoing")) (await import("../jobs/pump")).kick(user);
  if (!job) return null;
  // Release 111: for a Trash cleanup the page must tell "Gmail deleted it" apart from "still in Trash", so the count
  // of items an Undo recorded as deleted is read from the items themselves (never guessed from the failed total).
  const lost = job.lane === "safe_noise_trash" ? (await store.listItems(job.jobId)).filter((i) => i.state === "failed" && i.reason === jobs.LOST_REASON).length : undefined;
  return { ...jobs.toPublic(job), ...(lost !== undefined ? { lost } : {}) };
}

/** What a cleanup kept back and why (read-only; the reasons are what the job already stored, sender/subject from the index). */
export async function tidyJobItems(user: AuthenticatedUser, jobId: string): Promise<import("./tidyJobs").HeldItem[]> {
  const jobs = await import("./tidyJobs");
  return jobs.heldItems(new jobs.PgTidyJobStore(user), jobId, envForUser(user).index.getIndexedMessages());
}

/** Job-level Undo: the pump restores batch by batch through the engine inverse. */
export async function tidyUndoJob(user: AuthenticatedUser, jobId: string): Promise<TidyJob> {
  const jobs = await import("./tidyJobs");
  const job = await jobs.requestUndo(new jobs.PgTidyJobStore(user), jobId);
  (await import("../jobs/pump")).kick(user);
  return jobs.toPublic(job);
}

/* ---------------- Continuous Tidy: "Keep my inbox tidy" (2026-09-06) ---------------- */

export function tidySettings(user: AuthenticatedUser): import("./tidySettings").TidySettings {
  return envForUser(user).settings.get();
}

/**
 * Operator gate (td77 beta): unattended Tidy runs, and can be switched on, only while XAVIOUR_CONTINUOUS_TIDY is exactly
 * "on". Absent = off for everyone, whatever a user's own setting says — so every move stays one the user approved.
 */
export const continuousTidyAllowed = (env: Record<string, string | undefined> = process.env): boolean => env.XAVIOUR_CONTINUOUS_TIDY === "on";

/** The one standing decision: switch quiet handling of NEW safe noise on or off. Nothing moves at switch time. */
export function tidySetContinuous(user: AuthenticatedUser, on: boolean): import("./tidySettings").TidySettings {
  // Switching off always works; switching on while the operator gate is closed leaves it off (the response says so).
  const v = envForUser(user).settings.setContinuous(on && continuousTidyAllowed());
  // Server-side record of the standing decision (ids only, no content); the timestamp itself is persisted with the flag.
  console.log(`[tidy-settings] keep-my-inbox-tidy ${on ? "ON" : "OFF"} for ${user.tenantId}|${user.userId}${v.continuousTidyAt ? ` (since ${v.continuousTidyAt})` : ""}`);
  return v;
}

/**
 * Called after every incremental sync with the inbox ids first seen by it. When
 * the flag is on, the HIGH safe-noise subset becomes an ordinary background job
 * (same gate, engine, audit and Undo as a clean-up); everything else is left
 * untouched. No job while another is active — the next sync catches up.
 */
export async function runContinuousTidy(user: AuthenticatedUser, env: PipelineEnv, ctx: GoogleAccountContext, newIds: string[]): Promise<TidyJob | null> {
  if (!continuousTidyAllowed() || newIds.length === 0 || !env.settings.get().continuousTidy || !env.index.getProgress().complete) return null;
  const jobs = await import("./tidyJobs");
  const job = await jobs.startContinuousJob(new jobs.PgTidyJobStore(user), env, ctx.account.id, newIds);
  if (!job) return null;
  (await import("../jobs/pump")).kick(user);
  return jobs.toPublic(job);
}

export async function tidyUndo(user: AuthenticatedUser, ctx: GoogleAccountContext, auditId: string): Promise<TidyHistoryEntry> {
  const env = envForUser(user);
  const actions = await import("./actions");
  return toHistory(await actions.undoTidyBatch(ctx, env, { auditId, requestedBy: "user", userConfirmed: true }));
}

export async function tidyHistory(user: AuthenticatedUser): Promise<TidyHistoryEntry[]> {
  const env = envForUser(user);
  return env.audit.list().map(toHistory).sort((a, b) => b.at.localeCompare(a.at));
}
