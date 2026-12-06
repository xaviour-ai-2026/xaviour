/**
 * Phase C — Tidy durability on the td39 schema (migrations 0001–0009 only).
 *
 * End to end through the REAL pieces: the pump's own step (lease claim → recovery sweep → stepJob/stepUndo
 * → release), runTidyLane's live gate, the action engine, Postgres under forced RLS, and the fake Google
 * from testHarness whose mailbox and mutation counter cannot be faked by the code under test. A "restart"
 * forgets every in-memory cache (pipeline envs) so only what Postgres holds survives, exactly as after an
 * ECS task replacement. A mid-call process death is reproduced the only way a test can: Gmail applies the
 * write, then the execution row is left in EXTERNAL_STARTED with a back-dated start, as a dead task leaves it.
 *
 * Tenant prefix: "t-pc" (suites run concurrently). Run: pnpm test:durability
 */
import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import { createHarness, type Harness, type TestAccount } from "../actions/testHarness";
import { execute, propose, confirm, reconcileUnknown } from "../actions/engine";
import * as repo from "../actions/repository";
import { pumpInternals } from "../jobs/pump";
import { _resetPipelineEnvs, getPipelineEnv } from "./env";
import { AuditLog, type AuditEntry } from "./actions";
import { JOB_BATCH, PgTidyJobStore, requestUndo, stepJob } from "./tidyJobs";
import { recoverInFlight } from "./tidyRecovery";
import { getStateStore } from "../state/stateStore";
import { MailIndex } from "./indexer";
import { contextFor, getBroker } from "../google/accountContext";
import { getVault } from "../vault";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";
const TA = "t-pc-a"; const TB = "t-pc-b";
const TIDY_LABEL = "Xaviour/Tidy-7d";

let harness!: Harness;
let a!: TestAccount; let b!: TestAccount;
const admin = new Pool({ connectionString: ADMIN_URL, max: 2 });

async function wipeTidy(): Promise<void> {
  await admin.query(`DELETE FROM tidy_job_items WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  await admin.query(`DELETE FROM tidy_jobs WHERE tenant_id IN ($1,$2)`, [TA, TB]);
}
before(async () => {
  await wipeTidy();
  const built = await createHarness({ accounts: [{ tenantId: TA, userId: "u-pc-a", sub: "pc-a" }, { tenantId: TB, userId: "u-pc-b", sub: "pc-b" }] });
  harness = built.harness; a = built.accounts[0]!; b = built.accounts[1]!;
  pumpInternals.state.sleep = async () => {}; // the pump's waits are policy, not behaviour under test
});
after(async () => { await wipeTidy(); await harness.cleanup(); await admin.end(); });
beforeEach(async () => {
  await wipeTidy();
  for (const t of ["action_audit", "action_executions", "action_confirmations", "action_proposals", "pending_decisions"]) await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [TA, TB]);
  a.mailbox.messages.clear(); b.mailbox.messages.clear();
  _resetPipelineEnvs();
});

/* ── helpers ──────────────────────────────────────────────────────────── */

/** n bulk promotions the live gate rates HIGH safe noise (old, list-unsubscribe, promo category, no relationship). */
function seed(acc: TestAccount, n: number, prefix = "m"): string[] {
  return Array.from({ length: n }, (_, i) => harness.newMessage(acc, {
    id: `${prefix}${i}`, from: `Deals ${i} <deals@shop${i}.example>`, subject: "Weekend sale — 20% off everything",
    labelIds: ["INBOX", "CATEGORY_PROMOTIONS"], listUnsubscribe: true,
  }).id);
}
const owner = (acc: TestAccount) => ({ tenantId: acc.user.tenantId, userId: acc.user.userId });
const inInbox = (acc: TestAccount, id: string) => acc.mailbox.messages.get(id)!.labelIds.includes("INBOX");
const tidyLabelId = (acc: TestAccount) => acc.mailbox.labels.get(TIDY_LABEL);
const archivedByTidy = (acc: TestAccount, id: string) => !inInbox(acc, id) && acc.mailbox.messages.get(id)!.labelIds.includes(tidyLabelId(acc)!);
/** An ECS task replacement: every in-memory cache is gone; only Postgres (and Gmail) remain. */
const restart = () => _resetPipelineEnvs();

/** Run the pump's own step for an owner until it reports no active job (or the cap is hit). */
async function drain(acc: TestAccount, cap = 40): Promise<number> {
  let steps = 0;
  while (steps < cap && (await pumpInternals.stepOwner(owner(acc)))) steps++;
  return steps;
}
async function items(jobId: string): Promise<Record<string, number>> {
  const r = await admin.query(`SELECT state, count(*)::int n FROM tidy_job_items WHERE job_id=$1 GROUP BY state`, [jobId]);
  return Object.fromEntries(r.rows.map((x) => [x.state, x.n]));
}
async function execStates(tenant: string): Promise<string[]> {
  return (await admin.query(`SELECT state FROM action_executions WHERE tenant_id=$1 ORDER BY created_at`, [tenant])).rows.map((r) => r.state);
}

/* ── the lease ────────────────────────────────────────────────────────── */

describe("cross-process job lease", () => {
  it("exactly one of many concurrent claims wins; a stale token can neither renew nor release; another tenant cannot touch it", async () => {
    const job = await new PgTidyJobStore(a.user).createJob(a.accountId, seed(a, 3), "manual");
    const claims = await Promise.all(Array.from({ length: 10 }, () => new PgTidyJobStore(a.user).claimLease(job.jobId, 120)));
    const winners = claims.filter(Boolean);
    assert.equal(winners.length, 1, "one lease holder");
    const token = winners[0]!;
    const s = new PgTidyJobStore(a.user);
    const renewed = await s.renewLease(job.jobId, token, 120);
    assert.ok(renewed && renewed !== token, "the holder renews and gets a fresh token");
    assert.equal(await s.renewLease(job.jobId, token, 120), null, "the superseded token no longer renews");
    await s.releaseLease(job.jobId, token); // stale: must be a no-op
    assert.equal(await s.claimLease(job.jobId, 120), null, "a stale release did not free the live lease");
    // Tenant B, even holding the right token, reaches zero rows under RLS.
    await new PgTidyJobStore(b.user).releaseLease(job.jobId, renewed!);
    assert.equal(await new PgTidyJobStore(b.user).claimLease(job.jobId, 120), null);
    assert.equal(await s.claimLease(job.jobId, 120), null, "B's release did nothing");
    await s.releaseLease(job.jobId, renewed!);
    assert.ok(await s.claimLease(job.jobId, 120), "the holder's own release frees it");
  });

  it("a step that lost its lease starts no Gmail write, and a later gate pass never downgrades a moved message to skipped", async () => {
    const ids = seed(a, 5);
    const store = new PgTidyJobStore(a.user);
    const job = await store.createJob(a.accountId, ids, "manual");
    const env = await getPipelineEnv(a.user, a.accountId);
    const ctx = contextFor((await (await getVault()).listAccounts(a.user))[0]!, await getBroker());
    const writes = harness.counters.batchModify;
    const { runTidyLane, undoTidyBatch } = await import("./actions");
    await assert.rejects(stepJob(store, ctx, env, job.jobId, { lane: runTidyLane, undo: undoTidyBatch, recover: recoverInFlight, stillOwner: async () => false }), { name: "LeaseLostError" });
    assert.equal(harness.counters.batchModify, writes);
    assert.deepEqual(await items(job.jobId), { pending: 5 });
    await store.markItems(job.jobId, ids, "moved", { auditId: "a1", executionId: "00000000-0000-4000-8000-000000000001" });
    await store.markItems(job.jobId, ids, "skipped", { reason: "held: already archived (idempotent skip)" });
    assert.deepEqual(await items(job.jobId), { moved: 5 });
  });

  it("two pump steppers racing on one job never duplicate a Gmail write or an execution", async () => {
    const ids = seed(a, JOB_BATCH * 2 + 10); // three batches
    const job = await new PgTidyJobStore(a.user).createJob(a.accountId, ids, "manual");
    const before = harness.counters.batchModify;
    // Two "processes" stepping the same owner at once, repeatedly, until the job is finished.
    for (let round = 0; round < 12; round++) await Promise.all([pumpInternals.stepOwner(owner(a)), pumpInternals.stepOwner(owner(a))]);
    const done = (await new PgTidyJobStore(a.user).getJob(job.jobId))!;
    assert.equal(done.status, "complete");
    assert.equal(done.moved, ids.length);
    assert.equal(harness.counters.batchModify - before, 3, "one Gmail write per batch, never two");
    assert.deepEqual(await execStates(TA), ["SUCCEEDED", "SUCCEEDED", "SUCCEEDED"]);
    assert.ok(ids.every((id) => archivedByTidy(a, id)));
    const audit = await admin.query(`SELECT count(*)::int n, count(DISTINCT execution_id)::int d FROM action_audit WHERE tenant_id=$1 AND execution_id IS NOT NULL`, [TA]);
    assert.equal(audit.rows[0].n, 3); assert.equal(audit.rows[0].d, 3);
  });
});

/* ── restart, unknown outcomes, partial writes ────────────────────────── */

describe("restart and unknown Gmail outcomes", () => {
  it("restart mid-job: the next task resumes from the next pending batch; Undo after the restart restores everything", async () => {
    const ids = seed(a, JOB_BATCH + 20);
    const job = await new PgTidyJobStore(a.user).createJob(a.accountId, ids, "manual");
    assert.equal(await pumpInternals.stepOwner(owner(a)), true); // batch 1
    restart();
    await drain(a);
    const done = (await new PgTidyJobStore(a.user).getJob(job.jobId))!;
    assert.equal(done.status, "complete"); assert.equal(done.moved, ids.length);
    restart();
    await requestUndo(new PgTidyJobStore(a.user), job.jobId);
    restart();
    await drain(a);
    const undone = (await new PgTidyJobStore(a.user).getJob(job.jobId))!;
    assert.equal(undone.status, "undone"); assert.equal(undone.restored, ids.length);
    assert.ok(ids.every((id) => inInbox(a, id) && !a.mailbox.messages.get(id)!.labelIds.includes(tidyLabelId(a)!)), "exact prior state: INBOX back, Tidy label off");
  });

  it("process dies mid-Gmail-call: a fresh in-flight call makes the step wait with no Gmail write; once stale it is reconciled and linked to Undo", async () => {
    const ids = seed(a, 10);
    const job = await new PgTidyJobStore(a.user).createJob(a.accountId, ids, "manual");
    harness.failNextMutation("applied-then-network"); // Gmail applies it; this task never learns the outcome
    await pumpInternals.stepOwner(owner(a));
    // Make it look exactly like a task that died after markExternalStarted: EXTERNAL_STARTED, items untouched.
    const ex = (await admin.query(`SELECT id FROM action_executions WHERE tenant_id=$1`, [TA])).rows[0].id as string;
    await admin.query(`UPDATE action_executions SET state='EXTERNAL_STARTED', completed_at=NULL, external_started_at=now() WHERE id=$1`, [ex]);
    await admin.query(`UPDATE tidy_job_items SET state='pending', reason=NULL WHERE job_id=$1`, [job.jobId]);
    restart();
    const writes = harness.counters.batchModify;
    await pumpInternals.stepOwner(owner(a)); // fresh start time → the sweep says wait
    assert.equal(harness.counters.batchModify, writes, "no Gmail write while another call may still own the ids");
    assert.deepEqual(await items(job.jobId), { pending: 10 });
    await admin.query(`UPDATE action_executions SET external_started_at=now() - interval '10 minutes' WHERE id=$1`, [ex]);
    await drain(a);
    assert.equal(harness.counters.batchModify, writes, "reconciliation reads labels; it never repeats the write");
    assert.deepEqual(await items(job.jobId), { moved: 10 });
    assert.deepEqual(await execStates(TA), ["SUCCEEDED"]);
    const link = await admin.query(`SELECT count(DISTINCT audit_id)::int n, min(execution_id::text) e FROM tidy_job_items WHERE job_id=$1`, [job.jobId]);
    assert.equal(link.rows[0].n, 1); assert.equal(link.rows[0].e, ex, "items point at the execution that really moved them");
    restart();
    await requestUndo(new PgTidyJobStore(a.user), job.jobId);
    await drain(a);
    assert.ok(ids.every((id) => inInbox(a, id)), "Undo after the crash restores every reconciled message");
  });

  it("partial Gmail mutation: the applied part is linked to Undo, the rest is retried once, nothing is written twice", async () => {
    const ids = seed(a, 12);
    const job = await new PgTidyJobStore(a.user).createJob(a.accountId, ids, "manual");
    harness.failNextMutation({ partial: 5 });
    const writes = harness.counters.batchModify;
    await drain(a);
    const done = (await new PgTidyJobStore(a.user).getJob(job.jobId))!;
    assert.equal(done.status, "complete"); assert.equal(done.moved, 12); assert.equal(done.failed, 0);
    assert.equal(harness.counters.batchModify - writes, 2, "the partial write + ONE retry for the 7 that never moved");
    assert.ok(ids.every((id) => archivedByTidy(a, id)));
    const ex = await admin.query(`SELECT state, error_class, result->'executedIds' AS ids FROM action_executions WHERE tenant_id=$1 ORDER BY created_at`, [TA]);
    assert.equal(ex.rows[0].state, "SUCCEEDED"); assert.equal(ex.rows[0].error_class, "reconciled_partial"); assert.equal(ex.rows[0].ids.length, 5);
    assert.equal(ex.rows[1].state, "SUCCEEDED"); assert.equal(ex.rows[1].ids.length, 7);
    // Undo after the partial failure: both executions reversed, every message back.
    await requestUndo(new PgTidyJobStore(a.user), job.jobId);
    await drain(a);
    assert.equal((await new PgTidyJobStore(a.user).getJob(job.jobId))!.restored, 12);
    assert.ok(ids.every((id) => inInbox(a, id)));
  });

  it("Undo whose Gmail outcome is unknown is reconciled, not repeated, and the job finishes undone", async () => {
    const ids = seed(a, 8);
    const job = await new PgTidyJobStore(a.user).createJob(a.accountId, ids, "manual");
    await drain(a);
    await requestUndo(new PgTidyJobStore(a.user), job.jobId);
    harness.failNextMutation("applied-then-network");
    const writes = harness.counters.batchModify;
    await drain(a);
    assert.equal(harness.counters.batchModify - writes, 1, "the reversal reached Gmail once and was never re-sent");
    const j = (await new PgTidyJobStore(a.user).getJob(job.jobId))!;
    assert.equal(j.status, "undone"); assert.equal(j.restored, 8);
    assert.ok(ids.every((id) => inInbox(a, id)));
    const rev = await admin.query(`SELECT e.state, o.reversed_by = e.id AS linked FROM action_executions e JOIN action_executions o ON o.id = e.reversal_of WHERE e.tenant_id=$1`, [TA]);
    assert.equal(rev.rows[0].state, "SUCCEEDED"); assert.equal(rev.rows[0].linked, true);
  });

  it("Undo still works when the batch's audit row was lost: the item's execution id is enough, and it never reverses twice", async () => {
    const ids = seed(a, 6);
    const job = await new PgTidyJobStore(a.user).createJob(a.accountId, ids, "manual");
    await drain(a);
    await admin.query(`DELETE FROM action_audit WHERE tenant_id=$1`, [TA]); // the write-behind save never landed
    restart();
    await requestUndo(new PgTidyJobStore(a.user), job.jobId);
    await drain(a);
    assert.ok(ids.every((id) => inInbox(a, id)));
    const writes = harness.counters.batchModify;
    const again = await import("./actions").then((m) => m.undoTidyBatch);
    const env = await getPipelineEnv(a.user, a.accountId);
    const ctx = contextFor((await (await getVault()).listAccounts(a.user))[0]!, await getBroker());
    const ex = (await admin.query(`SELECT execution_id FROM tidy_job_items WHERE job_id=$1 LIMIT 1`, [job.jobId])).rows[0].execution_id as string;
    await assert.rejects(again(ctx, env, { auditId: "act-missing", executionId: ex, requestedBy: "user", userConfirmed: true }), /Already undone|already been undone/i);
    assert.equal(harness.counters.batchModify, writes, "a second undo never reaches Gmail");
  });
});

/* ── reconcileUnknown directly ────────────────────────────────────────── */

describe("reconcileUnknown (engine)", () => {
  async function archiveUnknown(ids: string[], mode: Parameters<Harness["failNextMutation"]>[0]): Promise<string> {
    const p = await propose(a.user, a.accountId, { action: { type: "ARCHIVE_MESSAGE", params: { messageIds: ids, label: TIDY_LABEL } }, origin: "user" });
    if (!p.ok) assert.fail(p.reason);
    await confirm(a.user, p.proposal.id);
    harness.failNextMutation(mode);
    const r = await execute(a.user, p.proposal.id);
    if (r.ok || r.status !== "needs_reconcile" || !r.execution) assert.fail(`expected needs_reconcile with the execution, got ${r.status}`);
    return r.execution.id;
  }

  it("applied → SUCCEEDED with the inverse; not applied → FAILED_RETRYABLE; a settled execution is never rewritten", async () => {
    const applied = await archiveUnknown(seed(a, 3, "ra"), "applied-then-network");
    const r1 = await reconcileUnknown(a.user, applied);
    assert.ok(r1.ok && r1.state === "SUCCEEDED" && r1.executedIds.length === 3);
    const e1 = (await repo.getExecution(a.user, applied))!;
    assert.equal((e1.result as { inverse?: { type: string } }).inverse?.type, "UNARCHIVE_MESSAGE");
    const notApplied = await archiveUnknown(seed(a, 3, "rn"), "network");
    const r2 = await reconcileUnknown(a.user, notApplied);
    assert.ok(r2.ok && r2.state === "FAILED_RETRYABLE");
    const r3 = await reconcileUnknown(a.user, applied);
    assert.equal(r3.ok, false, "SUCCEEDED is final");
  });

  it("a message the user archived by hand (no Xaviour label) is never claimed as ours", async () => {
    const ids = seed(a, 2, "hand");
    const ex = await archiveUnknown(ids, "network"); // nothing applied by us…
    a.mailbox.messages.get(ids[0]!)!.labelIds = ["CATEGORY_PROMOTIONS"]; // …but the user archived one themselves
    const r = await reconcileUnknown(a.user, ex);
    assert.ok(r.ok && r.state === "FAILED_RETRYABLE");
  });

  it("tenant B cannot reconcile, list or even see tenant A's executions", async () => {
    const ex = await archiveUnknown(seed(a, 2, "iso"), "applied-then-network");
    const r = await reconcileUnknown(b.user, ex);
    assert.equal(r.ok, false);
    assert.equal((await repo.getExecution(a.user, ex))!.state, "UNKNOWN_NEEDS_RECONCILE", "untouched by B");
    assert.deepEqual(await repo.listUnsettledMailExecutions(b.user, a.accountId, "2000-01-01T00:00:00Z", 180), []);
    assert.equal((await repo.listUnsettledMailExecutions(a.user, a.accountId, "2000-01-01T00:00:00Z", 180)).length, 1);
  });

  it("the recovery sweep is idempotent: running it twice adds no audit entry and no Gmail call", async () => {
    const ids = seed(a, 4);
    const job = await new PgTidyJobStore(a.user).createJob(a.accountId, ids, "manual");
    harness.failNextMutation("applied-then-network");
    await pumpInternals.stepOwner(owner(a));
    const env = await getPipelineEnv(a.user, a.accountId);
    const store = new PgTidyJobStore(a.user);
    const writes = harness.counters.batchModify;
    assert.equal(await recoverInFlight(store, env, (await store.getJob(job.jobId))!), "clear");
    assert.equal(await recoverInFlight(store, env, (await store.getJob(job.jobId))!), "clear");
    assert.equal(harness.counters.batchModify, writes);
    assert.equal((await admin.query(`SELECT count(*)::int n FROM action_audit WHERE tenant_id=$1`, [TA])).rows[0].n, 1);
    assert.deepEqual(await items(job.jobId), { moved: 4 });
  });
});

/* ── audit + cursor persistence ───────────────────────────────────────── */

describe("audit survival and cursor persistence (Postgres)", () => {
  const entry = (id: string, over: Partial<AuditEntry> = {}): AuditEntry => ({ auditId: id, at: new Date().toISOString(), action: "quarantineSafeNoise", requestedBy: "user", userConfirmed: true, requestedIds: 1, executedIds: [`x-${id}`], skippedIds: [], reversible: true, ...over });

  it("two writers appending concurrently never erase each other; entries are immutable except one undo mark", async () => {
    const w1 = new AuditLog((await getStateStore(a.user, a.accountId)).audit, []);
    const w2 = new AuditLog((await getStateStore(a.user, a.accountId)).audit, []);
    for (let i = 0; i < 20; i++) { w1.append(entry(`w1-${i}`)); w2.append(entry(`w2-${i}`)); }
    assert.equal(await w1.flush(), true); assert.equal(await w2.flush(), true);
    assert.equal((await admin.query(`SELECT count(*)::int n FROM action_audit WHERE tenant_id=$1`, [TA])).rows[0].n, 40, "old full-replace save would keep only the last writer's 20");
    // Immutability: a re-save with different content changes nothing; undone_at is set once and never cleared.
    const store = (await getStateStore(a.user, a.accountId)).audit;
    await store.saveDelta!([entry("w1-0", { executedIds: ["tampered"], executionId: "00000000-0000-4000-8000-00000000dead" })]);
    w1.markUndone("w1-1", "2026-09-22T10:00:00.000Z"); await w1.flush();
    await store.saveDelta!([entry("w1-1")]); // a copy without the mark must not clear it
    const rows = await admin.query(`SELECT audit_id, executed_ids, execution_id, undone_at FROM action_audit WHERE tenant_id=$1 AND audit_id IN ('w1-0','w1-1') ORDER BY audit_id`, [TA]);
    assert.deepEqual(rows.rows[0].executed_ids, ["x-w1-0"]); assert.equal(rows.rows[0].execution_id, null);
    assert.equal(rows.rows[1].undone_at.toISOString(), "2026-09-22T10:00:00.000Z");
    // A third copy reloads and sees everyone's entries.
    const w3 = new AuditLog(store, []); await w3.reload();
    assert.equal(w3.list().length, 40);
  });

  it("the inventory cursor and history anchor survive a restart; a complete inventory clears the cursor; other meta keys are kept", async () => {
    const store = await getStateStore(a.user, a.accountId);
    await store.settings.save({ continuousTidy: true, continuousTidyAt: "2026-09-22T00:00:00.000Z" });
    await store.index.saveDelta!({ version: 1, complete: false, totalEstimate: 9, pageToken: "p7", historyId: "h-100", upserts: [], removals: [] });
    let loaded = (await (await getStateStore(a.user, a.accountId)).index.load())!;
    assert.equal(loaded.pageToken, "p7"); assert.equal(loaded.historyId, "h-100");
    assert.equal((await store.settings.load())?.continuousTidy, true, "the cursor merge keeps the other meta keys");
    await store.index.saveDelta!({ version: 1, complete: false, totalEstimate: 9, pageToken: "p8", upserts: [], removals: [] });
    assert.equal((await store.index.load())!.historyId, "h-100", "a persist without an anchor keeps the stored one");
    await store.index.saveDelta!({ version: 1, complete: true, totalEstimate: 9, historyId: "h-101", upserts: [], removals: [] });
    loaded = (await store.index.load())!;
    assert.equal(loaded.pageToken, undefined); assert.equal(loaded.historyId, "h-101");
    // Tenant B never sees A's cursor.
    await assert.rejects((await getStateStore(b.user, a.accountId)).index.load().then((f) => { if (f?.pageToken || f?.historyId) throw new Error("leak"); throw new Error("empty"); }), /empty/);
  });

  it("a resumed inventory walks on from the stored cursor, and a cursor Gmail rejects restarts the walk instead of failing every sync", async () => {
    seed(a, 700, "inv");
    const ctx = contextFor((await (await getVault()).listAccounts(a.user))[0]!, await getBroker());
    const saved: { pageToken?: string }[] = [];
    const memStore = { load: async () => null, save: async () => {}, saveDelta: async (d: { pageToken?: string }) => { saved.push({ pageToken: d.pageToken }); } };
    const idx = new MailIndex(memStore as never, { version: 1, complete: false, totalEstimate: 700, pageToken: "p600", items: {} });
    const p1 = await idx.advanceIndex(ctx, a.email, "h1");
    await idx.flush();
    assert.equal(p1.indexedCount, 100, "resumed from offset 600, not page one");
    assert.ok(!idx.getIndexedMessages().some((m) => m.id === "inv0"), "page one was not re-listed");
    harness.rejectPageToken("p999");
    const stale = new MailIndex(memStore as never, { version: 1, complete: false, totalEstimate: 250, pageToken: "p999", items: {} });
    const p2 = await stale.advanceIndex(ctx, a.email, "h1");
    assert.ok(p2.indexedCount > 0, "the walk restarted from page one instead of throwing");
    await stale.flush();
    assert.equal(saved.at(-1)!.pageToken, "p400", "an unfinished walk persists its next cursor with the delta (the rejected page used 1 of the 5 page slots)");
    harness.rejectPageToken(null);
  });
});
