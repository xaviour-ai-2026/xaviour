/**
 * Tidy jobs on the REAL local Postgres (product pass 2026-09-06): a clean-up in
 * progress resumes after a "restart" (a fresh store instance re-reads the job
 * from the tables — what the pump does after resumeAll), and tenant isolation
 * holds under the forced RLS: another tenant can neither see nor touch it.
 */
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { AuthenticatedUser } from "../identity";
import { injectPoolForTests } from "../db";
import { JOB_BATCH, PgTidyJobStore } from "./tidyJobs";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const TA = "t-job-a"; const TB = "t-job-b";
const userA: AuthenticatedUser = { tenantId: TA, userId: "u-job-a", sessionId: "s" };
const userB: AuthenticatedUser = { tenantId: TB, userId: "u-job-b", sessionId: "s" };
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
let accA = ""; let accB = "";

async function wipe(): Promise<void> {
  for (const t of ["tidy_job_items", "tidy_jobs"]) await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM google_accounts WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM users WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM tenants WHERE id IN ($1,$2)`, [TA, TB]);
}
before(async () => {
  await wipe();
  for (const [t, u] of [[TA, "u-job-a"], [TB, "u-job-b"]] as const) { await admin.query(`INSERT INTO tenants (id) VALUES ($1)`, [t]); await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2)`, [t, u]); }
  const mk = async (t: string, u: string, sub: string) => (await admin.query(`INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek, key_version, granted_scopes, connected_at) VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id`, [t, u, sub, `${sub}@example.com`])).rows[0].id as string;
  accA = await mk(TA, "u-job-a", "sub-job-a"); accB = await mk(TB, "u-job-b", "sub-job-b");
});
after(async () => { await wipe(); await admin.end(); injectPoolForTests(null); });

const ids = (n: number) => Array.from({ length: n }, (_, i) => `pg-m${i}`);

describe("tidy jobs (Postgres): restart resume + tenant isolation", () => {
  it("a clean-up mid-way resumes from the next pending id after a restart, with exact counts", async () => {
    const store = new PgTidyJobStore(userA);
    const job = await store.createJob(accA, ids(120), "manual");
    const first = await store.nextPending(job.jobId, JOB_BATCH);
    await store.markItems(job.jobId, first.map((i) => i.messageId), "moved", { auditId: "a1", executionId: "00000000-0000-4000-8000-000000000001" });
    await store.markItems(job.jobId, ["pg-m60"], "skipped", { reason: "review: Uncertain — 1 supporting, 1 opposing → Review" });
    // "Restart": a brand-new store instance knows nothing but the tables.
    const resumed = new PgTidyJobStore(userA);
    const active = await resumed.activeJob();
    assert.equal(active?.jobId, job.jobId);
    assert.equal(active?.status, "running");
    assert.equal(active?.moved, 50); assert.equal(active?.skipped, 1); assert.equal(active?.review, 1);
    const next = await resumed.nextPending(job.jobId, JOB_BATCH);
    assert.equal(next.length, 50);
    assert.equal(next[0]?.messageId, "pg-m50");
    assert.ok(!next.some((i) => i.messageId === "pg-m60"));
    // A refused forward batch goes back to pending exactly once.
    await resumed.markItems(job.jobId, next.map((i) => i.messageId), "failed", { reason: "GmailApiError" });
    assert.equal(await resumed.resetForwardFailures(job.jobId), 50);
    assert.equal(await resumed.resetForwardFailures(job.jobId), 0, "second pass never re-queues");
  });

  it("tenant B cannot see, read or mutate tenant A's clean-up", async () => {
    const a = new PgTidyJobStore(userA);
    const jobA = (await a.activeJob())!;
    const b = new PgTidyJobStore(userB);
    assert.equal(await b.activeJob(), null);
    assert.equal(await b.latestJob(), null);
    assert.equal(await b.getJob(jobA.jobId), null);
    assert.deepEqual(await b.nextPending(jobA.jobId, 10), []);
    await b.markItems(jobA.jobId, ["pg-m70"], "moved", { auditId: "evil" }); // 0 rows under B's RLS context
    const still = await admin.query(`SELECT state FROM tidy_job_items WHERE tenant_id=$1 AND job_id=$2 AND message_id='pg-m70'`, [TA, jobA.jobId]);
    assert.equal(still.rows[0]!.state, "pending");
    assert.equal((await a.getJob(jobA.jobId))!.moved, 50);
  });

  it("the lane is stored with the job: the default stays safe noise, a Reference selection reads back as Reference", async () => {
    const a = new PgTidyJobStore(userA);
    const running = (await a.activeJob())!;
    assert.equal(running.lane, "safe_noise", "the default lane is unchanged");
    await a.setStatus(running.jobId, "complete");
    const ref = await a.createJob(accA, ["pg-r1"], "manual", "reference");
    assert.equal((await new PgTidyJobStore(userA).getJob(ref.jobId))?.lane, "reference");
    await a.setStatus(ref.jobId, "complete");
  });
});
