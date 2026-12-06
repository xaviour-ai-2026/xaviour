/**
 * Tidy start latency audit (2026-09-06): the job methods take the per-user env
 * WITHOUT a Gmail sync, a duplicate click returns the same job, and a job
 * snapshotted from a stale index is still safe because the live gate decides
 * per message at write time (an id that is no longer in the inbox, or that
 * the live engine no longer rates HIGH, is held — never moved).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import type { PipelineEnv } from "./env";
import type { AuditEntry } from "./actions";
import { ensureEnv, envForUser, snapshotIsStale } from "./store";
import { startJob, stepJob, type StepDeps } from "./tidyJobs";

process.env.XAVIOUR_STATE = "json";
const user: AuthenticatedUser = { tenantId: "t-start", userId: "u-start", sessionId: "s" };

describe("tidy start without a snapshot sync", () => {
  it("ensureEnv gives the job methods their env in well under a second and never runs a sync", async () => {
    const t0 = performance.now();
    const env = await ensureEnv(user, null);
    const ms = performance.now() - t0;
    assert.ok(env.index && env.prefs && env.settings, "durable-state handles present");
    assert.equal(envForUser(user), env, "the same env the mutation path uses");
    assert.ok(ms < 1000, `env in ${Math.round(ms)} ms`);
    assert.equal(snapshotIsStale(user), true, "no snapshot was built as a side effect");
  });
});

/* ── stale-index safety through the job + live gate (in-memory store, fake engine) ── */
import { JOB_BATCH, type ItemState, type JobItem, type JobRecord, type TidyJobStore, type TidyJobStatus } from "./tidyJobs";
class MemStore implements TidyJobStore {
  jobs = new Map<string, JobRecord>(); items = new Map<string, JobItem[]>(); private seq = 0;
  private recount(id: string) { const j = this.jobs.get(id)!; const it = this.items.get(id)!; j.moved = it.filter((i) => i.state === "moved").length; j.skipped = it.filter((i) => i.state === "skipped").length; j.review = it.filter((i) => i.state === "skipped" && (i.reason ?? "").startsWith("review:")).length; j.failed = it.filter((i) => i.state === "failed").length; j.restored = 0; }
  async activeJob() { return [...this.jobs.values()].find((j) => j.status === "running") ?? null; }
  async latestJob() { return [...this.jobs.values()].at(-1) ?? null; }
  async getJob(id: string) { return this.jobs.get(id) ?? null; }
  async createJob(acc: string, ids: string[]) { const jobId = `job-${++this.seq}`; const job: JobRecord = { jobId, tenantId: "t", userId: "u", googleAccountId: acc, lane: "safe_noise", origin: "manual", status: "running", approved: ids.length, moved: 0, skipped: 0, review: 0, failed: 0, restored: 0, startedAt: new Date().toISOString() }; this.jobs.set(jobId, job); this.items.set(jobId, ids.map((messageId, i) => ({ messageId, seq: i, state: "pending" as const }))); return job; }
  async nextPending(id: string, limit: number) { return this.items.get(id)!.filter((i) => i.state === "pending").slice(0, limit); }
  async nextRestorable() { return null; }
  async markItems(id: string, ids: string[], state: ItemState, extra: { reason?: string; auditId?: string; executionId?: string } = {}) { for (const i of this.items.get(id)!) if (ids.includes(i.messageId)) Object.assign(i, { state, ...extra }); this.recount(id); }
  async setStatus(id: string, status: TidyJobStatus) { const j = this.jobs.get(id)!; j.status = status; return j; }
  async listItems() { return []; } async claimLease() { return "lease"; } async renewLease() { return "lease"; } async releaseLease() {} async holdsLease() { return true; }
  async resetUndoFailures() {} async resetForwardFailures() { return 0; }
}
const row = (id: string, subject = "Weekend sale — 20% off everything") => ({ id, threadId: `t-${id}`, inInbox: true, category: "promo", receivedAt: "2026-08-01T10:00:00.000Z", fromEmail: `news@${id}.example`, fromName: "Brand", subject, hasListUnsubscribe: true, isFromNoReply: false, unread: false, sentByMe: false, labelIds: [] });

describe("stale index safety", () => {
  it("a job snapshotted from a stale index moves only what the LIVE gate still rates HIGH and still finds in the inbox", async () => {
    const store = new MemStore();
    const env = { audit: { flush: async () => true }, index: { getIndexedMessages: () => [row("still-noise"), row("archived-meanwhile"), row("replied-meanwhile")] } } as unknown as PipelineEnv;
    // The live gate (fake engine standing in for gateLane): one id is gone from the inbox, one is now a conversation.
    const live: Record<string, string> = { "archived-meanwhile": "already archived (idempotent skip)", "replied-meanwhile": "Protected (conversation) — never auto-mutates" };
    const deps: StepDeps = {
      recover: async () => "clear",
      lane: async (_c, _e, req) => ({ auditId: "a1", at: new Date().toISOString(), action: "quarantineSafeNoise", requestedBy: "user", userConfirmed: req.userConfirmed, requestedIds: req.ids.length, executedIds: req.ids.filter((id) => !live[id]), skippedIds: req.ids.filter((id) => live[id]).map((id) => ({ id, reason: live[id]! })), executionId: "e1", reversible: true } as AuditEntry),
      undo: async () => { throw new Error("not used"); },
    };
    const job = await startJob(store, env, "acc");
    assert.equal(job.approved, 3, "the stale index promised all three");
    while ((await stepJob(store, {} as GoogleAccountContext, env, job.jobId, deps)) !== "complete") { /* drain */ }
    const done = (await store.getJob(job.jobId))!;
    assert.equal(done.moved, 1); assert.equal(done.skipped, 2); assert.equal(done.review, 0);
    assert.deepEqual(store.items.get(job.jobId)!.filter((i) => i.state === "moved").map((i) => i.messageId), ["still-noise"]);
    assert.ok(store.items.get(job.jobId)!.filter((i) => i.state === "skipped").every((i) => i.reason?.startsWith("held:")));
    assert.ok(JOB_BATCH >= 3);
  });
});
