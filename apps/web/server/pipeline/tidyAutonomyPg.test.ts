/**
 * 0018 on the REAL local Postgres: durable provenance (manual vs continuous), completion semantics
 * (never plain "complete" with failed/unknown items), the Auto Handle account lease (fenced, one winner),
 * enrolment enumeration (only continuousTidy=true, usable accounts), truthful Handled metrics from
 * execution records (verified ⊆ handled; the index count is separate), and tenant isolation throughout.
 */
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { AuthenticatedUser } from "../identity";
import { injectPoolForTests } from "../db";
import { PgTidyJobStore, outcomeOf } from "./tidyJobs";
import { claimAccountLease, enumerateEnrolled, releaseAccountLease } from "../jobs/autoHandle";
import { handledMetrics } from "./handledMetrics";
import { recordVerification, markSucceededForReconcile, listUnverifiedMailExecutions, listStaleUnknownMailExecutions } from "../actions/repository";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const TA = "t-auto-a"; const TB = "t-auto-b";
const userA: AuthenticatedUser = { tenantId: TA, userId: "u-auto-a", sessionId: "s" };
const userB: AuthenticatedUser = { tenantId: TB, userId: "u-auto-b", sessionId: "s" };
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
let accA = ""; let accB = "";

async function wipe(): Promise<void> {
  for (const t of ["tidy_job_items", "tidy_jobs", "action_audit", "action_executions", "action_confirmations", "action_proposals", "sync_state"]) await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM google_accounts WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM users WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM tenants WHERE id IN ($1,$2)`, [TA, TB]);
}
before(async () => {
  await wipe();
  for (const [t, u] of [[TA, "u-auto-a"], [TB, "u-auto-b"]] as const) { await admin.query(`INSERT INTO tenants (id) VALUES ($1)`, [t]); await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2)`, [t, u]); }
  const mk = async (t: string, u: string, sub: string) => (await admin.query(`INSERT INTO google_accounts (tenant_id, user_id, google_sub, email, encrypted_refresh_token, wrapped_dek, key_version, granted_scopes, connected_at) VALUES ($1,$2,$3,$4,'ct','dek',1,'{}',now()) RETURNING id`, [t, u, sub, `${sub}@example.com`])).rows[0].id as string;
  accA = await mk(TA, "u-auto-a", "sub-auto-a"); accB = await mk(TB, "u-auto-b", "sub-auto-b");
  // A is enrolled in Auto Handle, B is not.
  await admin.query(`INSERT INTO sync_state (tenant_id, google_account_id, meta) VALUES ($1,$2,'{"continuousTidy":true}'::jsonb)`, [TA, accA]);
  await admin.query(`INSERT INTO sync_state (tenant_id, google_account_id, meta) VALUES ($1,$2,'{"continuousTidy":false}'::jsonb)`, [TB, accB]);
});
after(async () => { await wipe(); await admin.end(); injectPoolForTests(null); });

/** A SUCCEEDED archive execution for `ids` on account A, with its proposal; returns the execution id. */
async function archiveExecution(ids: string[], extra: { state?: string; verification?: string | null; errorClass?: string | null; reversedBy?: string | null; createdAgoSeconds?: number } = {}): Promise<string> {
  const p = await admin.query(
    `INSERT INTO action_proposals (tenant_id, user_id, google_account_id, action_type, resource_type, resource_refs, params, policy_decision, confirmation_required, origin, status, expires_at)
     VALUES ($1,$2,$3,'ARCHIVE_MESSAGE','gmail_message','[]',$4,'POLICY_CONTROLLED',false,'user','EXECUTED', now() + interval '1 hour') RETURNING id`,
    [TA, userA.userId, accA, JSON.stringify({ messageIds: ids, label: "Xaviour/Tidy-7d" })]);
  const e = await admin.query(
    `INSERT INTO action_executions (tenant_id, user_id, google_account_id, proposal_id, action_type, idempotency_key, state, result, error_class, google_resource_ref, verification, created_at, updated_at, completed_at)
     VALUES ($1,$2,$3,$4,'ARCHIVE_MESSAGE',$5,$6,$7,$8,'{"labelId":"L","label":"Xaviour/Tidy-7d"}',$9, now() - make_interval(secs => $10), now() - make_interval(secs => $10), now() - make_interval(secs => $10)) RETURNING id`,
    [TA, userA.userId, accA, p.rows[0].id, `k-${ids.join(",")}-${Math.random()}`, extra.state ?? "SUCCEEDED", JSON.stringify({ executedIds: ids, skipped: [], inverse: { type: "UNARCHIVE_MESSAGE", params: { messageIds: ids, label: "Xaviour/Tidy-7d" } } }), extra.errorClass ?? null, extra.verification ?? null, extra.createdAgoSeconds ?? 0]);
  return e.rows[0].id as string;
}

describe("0018 autonomy on Postgres", () => {
  it("provenance is durable: manual and continuous jobs are distinguishable without inferring from size or time", async () => {
    const store = new PgTidyJobStore(userA);
    const manual = await store.createJob(accA, ["m1", "m2"], "manual");
    assert.equal(manual.origin, "manual");
    await store.setStatus(manual.jobId, "complete");
    const cont = await store.createJob(accA, ["c1"], "continuous");
    assert.equal(cont.origin, "continuous");
    assert.equal((await store.getJob(cont.jobId))!.origin, "continuous");
    await store.setStatus(cont.jobId, "cancelled");
    const legacy = await admin.query(`SELECT origin FROM tidy_jobs WHERE tenant_id=$1 LIMIT 1`, [TA]);
    assert.ok(["manual", "continuous"].includes(legacy.rows[0].origin));
  });

  it("completion semantics: failed or unknown items never read as plain 'completed'", async () => {
    assert.equal(outcomeOf({ moved: 10, failed: 0 }, 0), "completed");
    assert.equal(outcomeOf({ moved: 10, failed: 2 }, 0), "completed_with_issues");
    assert.equal(outcomeOf({ moved: 0, failed: 5 }, 0), "failed");
    assert.equal(outcomeOf({ moved: 10, failed: 0 }, 1), "unknown");
    const store = new PgTidyJobStore(userA);
    const job = await store.createJob(accA, ["o1", "o2", "o3"], "manual");
    const exec = await archiveExecution(["o1", "o2"]);
    await store.markItems(job.jobId, ["o1", "o2"], "moved", { auditId: "a-1", executionId: exec });
    await store.markItems(job.jobId, ["o3"], "failed", { reason: "GmailApiError" });
    const done = await store.setStatus(job.jobId, "complete");
    assert.equal(done.outcome, "completed_with_issues");
    // The execution's outcome becomes unknown → the job's outcome follows on the next finish.
    assert.equal(await markSucceededForReconcile(userA, exec, "verify_ambiguous"), true);
    assert.equal((await store.setStatus(job.jobId, "complete")).outcome, "unknown");
  });

  it("enumeration returns only enrolled, usable accounts (routing ids only)", async () => {
    const rows = await enumerateEnrolled();
    const mine = rows.filter((r) => r.tenantId === TA || r.tenantId === TB);
    assert.deepEqual(mine, [{ tenantId: TA, userId: userA.userId, googleAccountId: accA }]);
    await admin.query(`UPDATE google_accounts SET reconnect_required_at = now() WHERE id=$1`, [accA]);
    assert.deepEqual((await enumerateEnrolled()).filter((r) => r.tenantId === TA), [], "reconnect-required accounts fail closed");
    await admin.query(`UPDATE google_accounts SET reconnect_required_at = NULL WHERE id=$1`, [accA]);
  });

  it("the account lease is fenced: one winner, a stale token cannot release the live lease, release frees it", async () => {
    const t1 = await claimAccountLease(userA, accA, 60);
    assert.ok(t1);
    assert.equal(await claimAccountLease(userA, accA, 60), null, "second claimant waits");
    await releaseAccountLease(userA, accA, "not-the-token");
    assert.equal(await claimAccountLease(userA, accA, 60), null, "a wrong token releases nothing");
    await releaseAccountLease(userA, accA, t1!);
    const t2 = await claimAccountLease(userA, accA, 60);
    assert.ok(t2 && t2 !== t1);
    await releaseAccountLease(userA, accA, t2!);
    // Another tenant can never touch A's lease row.
    assert.equal(await claimAccountLease(userB, accA, 60), null);
  });

  it("handled metrics come from execution records: verified ⊆ handled, restored and unknown separate, index count apart", async () => {
    const store = new PgTidyJobStore(userA);
    const before = await handledMetrics(userA, 0, null); // earlier cases in this file already left records
    const job = await store.createJob(accA, ["h1", "h2", "h3", "h4", "h5"], "manual");
    const verified = await archiveExecution(["h1", "h2"], { verification: "verified" });
    const unverified = await archiveExecution(["h3"], { verification: "unverified" });
    const ambiguous = await archiveExecution(["h4"], { verification: "ambiguous", state: "UNKNOWN_NEEDS_RECONCILE", errorClass: "verify_ambiguous" });
    await store.markItems(job.jobId, ["h1", "h2"], "moved", { auditId: "a-v", executionId: verified });
    await store.markItems(job.jobId, ["h3"], "moved", { auditId: "a-u", executionId: unverified });
    await store.markItems(job.jobId, ["h4"], "failed", { reason: "verify: ambiguous", executionId: ambiguous });
    await store.markItems(job.jobId, ["h5"], "skipped", { reason: "held: protected" });
    await store.setStatus(job.jobId, "complete");
    const m = await handledMetrics(userA, 7698, null);
    assert.equal(m.knownRoutine, 7698, "the classifier count travels separately");
    assert.equal(m.handledCurrent - before.handledCurrent, 3);
    assert.equal(m.verifiedHandled - before.verifiedHandled, 2, "unverified successes are not 'verified handled'");
    assert.equal(m.handledRecently - before.handledRecently, 3);
    assert.equal(m.unknown - before.unknown, 1);
    assert.equal(m.restored, 0);
    // Tenant isolation: B sees none of it.
    const b = await handledMetrics(userB, 1, null);
    assert.deepEqual([b.handledCurrent, b.verifiedHandled, b.unknown], [0, 0, 0]);
    // Verification persistence: a verified row is never downgraded.
    await recordVerification(userA, verified, "unverified");
    assert.equal((await admin.query(`SELECT verification FROM action_executions WHERE id=$1`, [verified])).rows[0].verification, "verified");
    // Sweep queries are user-scoped and bounded.
    assert.equal((await listUnverifiedMailExecutions(userA, accA, "2000-01-01T00:00:00Z", 10)).map((e) => e.id).includes(unverified), true);
    assert.deepEqual(await listUnverifiedMailExecutions(userB, accA, "2000-01-01T00:00:00Z", 10), []);
    const stale = await archiveExecution(["s1"], { state: "UNKNOWN_NEEDS_RECONCILE", errorClass: "external_outcome_unknown", createdAgoSeconds: 3600 });
    assert.ok((await listStaleUnknownMailExecutions(userA, accA, 900, 20)).some((e) => e.id === stale));
    assert.deepEqual(await listStaleUnknownMailExecutions(userB, accA, 900, 20), []);
  });
});
