/**
 * Tidy V2 job logic against an in-memory store: batches advance, the gate's
 * skips are counted (never retried), a failed batch does not stop the job,
 * undo restores batch by batch, one job per account.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { GoogleAccountContext } from "../google/accountContext";
import type { PipelineEnv } from "./env";
import type { AuditEntry } from "./actions";
import { JOB_BATCH, MAX_SELECTION, TidySelectionError, heldItems, plainHoldReason, requestUndo, startContinuousJob, startJob, startSelectedJob, stepJob, stepUndo, type ItemState, type JobItem, type JobOrigin, type JobRecord, type StepDeps, type TidyJobStore, type TidyJobStatus } from "./tidyJobs";

/** Minimal in-memory store mirroring the SQL semantics (counts derived from item states). */
class MemStore implements TidyJobStore {
  jobs = new Map<string, JobRecord>();
  items = new Map<string, JobItem[]>();
  private seq = 0;
  private recount(jobId: string) {
    const j = this.jobs.get(jobId)!; const it = this.items.get(jobId)!;
    j.moved = it.filter((i) => i.state === "moved" || i.state === "restored" || (i.state === "failed" && i.auditId)).length;
    j.skipped = it.filter((i) => i.state === "skipped").length;
    j.review = it.filter((i) => i.state === "skipped" && (i.reason ?? "").startsWith("review:")).length;
    j.failed = it.filter((i) => i.state === "failed").length;
    j.restored = it.filter((i) => i.state === "restored").length;
  }
  async activeJob() { return [...this.jobs.values()].find((j) => j.status === "running" || j.status === "undoing") ?? null; }
  async latestJob() { return [...this.jobs.values()].at(-1) ?? null; }
  async getJob(id: string) { return this.jobs.get(id) ?? null; }
  async createJob(googleAccountId: string, ids: string[], origin: JobOrigin = "manual", lane: JobRecord["lane"] = "safe_noise") {
    const jobId = `job-${++this.seq}`;
    const job: JobRecord = { jobId, tenantId: "t", userId: "u", googleAccountId, lane, origin, status: "running", approved: ids.length, moved: 0, skipped: 0, review: 0, failed: 0, restored: 0, startedAt: new Date().toISOString() };
    this.jobs.set(jobId, job); this.items.set(jobId, ids.map((messageId, i) => ({ messageId, seq: i, state: "pending" as const })));
    return job;
  }
  async nextPending(jobId: string, limit: number) { return this.items.get(jobId)!.filter((i) => i.state === "pending").slice(0, limit); }
  async nextRestorable(jobId: string) {
    const moved = this.items.get(jobId)!.filter((i) => i.state === "moved" && i.auditId);
    const last = moved.at(-1); if (!last) return null;
    return { auditId: last.auditId!, items: moved.filter((i) => i.auditId === last.auditId) };
  }
  async markItems(jobId: string, ids: string[], state: ItemState, extra: { reason?: string; auditId?: string; executionId?: string } = {}) {
    for (const i of this.items.get(jobId)!) if (ids.includes(i.messageId)) Object.assign(i, { state, ...extra });
    this.recount(jobId);
  }
  async setStatus(jobId: string, status: TidyJobStatus) { const j = this.jobs.get(jobId)!; j.status = status; if (status === "complete") j.completedAt = new Date().toISOString(); if (status === "undone") j.undoneAt = new Date().toISOString(); return j; }
  async listItems(jobId: string) { return this.items.get(jobId) ?? []; }
  async claimLease() { return "lease"; } async renewLease() { return "lease"; } async releaseLease() {} async holdsLease() { return true; }
  async resetForwardFailures(jobId: string) {
    let n = 0;
    for (const i of this.items.get(jobId)!) if (i.state === "failed" && !i.auditId && !(i.reason ?? "").startsWith("retried:")) { i.state = "pending"; i.reason = `retried: ${i.reason ?? ""}`; n++; }
    this.recount(jobId); return n;
  }
  async resetUndoFailures(jobId: string) { for (const i of this.items.get(jobId)!) if (i.auditId && (i.state === "failed" || (i.state === "moved" && (i.reason ?? "").startsWith("undo retry:")))) { i.state = "moved"; i.reason = undefined; } this.recount(jobId); }
}

const ctx = {} as GoogleAccountContext;
// Index rows the decision engine rates HIGH safe noise (bulk sender + marketing subject + no relationship):
// startJob now snapshots eligibility, not categories (2026-09-06).
const envWith = (ids: string[], extra: Record<string, unknown>[] = []) => ({ audit: { flush: async () => true }, index: { getIndexedMessages: () => [
  ...ids.map((id, i) => ({ id, threadId: `t-${id}`, inInbox: true, category: "promo", receivedAt: new Date(2026, 0, 1 + i).toISOString(), fromEmail: `news@brand${i}.example`, fromName: `Brand ${i}`, subject: "Weekend sale — 20% off everything", hasListUnsubscribe: true, isFromNoReply: false, unread: false, sentByMe: false, labelIds: [] })),
  ...extra,
] } }) as unknown as PipelineEnv;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);

/** runTidyLane stand-in: every id except those listed in `skip` is "executed"; `fail` throws. */
function fakeDeps(opts: { skip?: (id: string) => boolean; fail?: (call: number) => boolean; store?: MemStore; failUndo?: (auditId: string) => boolean } = {}) {
  const calls: { ids: string[] }[] = [];
  const undone: string[] = [];
  const deps: StepDeps = {
    recover: async () => "clear",
    lane: async (_c, _e, req) => {
      const call = calls.push({ ids: req.ids });
      if (opts.fail?.(call)) throw Object.assign(new Error("Gmail API failed (403)"), { name: "GmailApiError" });
      const executedIds = req.ids.filter((id) => !opts.skip?.(id));
      const skippedIds = req.ids.filter((id) => opts.skip?.(id)).map((id) => ({ id, reason: id === "m7" ? "Uncertain — 2 supporting, 1 opposing → Review" : "Protected (sector:travel) — never auto-mutates" }));
      return { auditId: `a${call}`, at: new Date().toISOString(), action: "quarantineSafeNoise", requestedBy: "user", userConfirmed: true, requestedIds: req.ids.length, executedIds, skippedIds, executionId: `e${call}`, reversible: true } as AuditEntry;
    },
    undo: async (_c, _e, req) => {
      undone.push(req.auditId);
      if (opts.failUndo?.(req.auditId)) throw Object.assign(new Error("Gmail API failed (403)"), { name: "GmailApiError" });
      const batch = [...(opts.store?.items.values() ?? [])].flat().filter((i) => i.auditId === req.auditId).map((i) => i.messageId);
      return { auditId: `u-${req.auditId}`, at: new Date().toISOString(), action: "undoBatch", requestedBy: "user", userConfirmed: true, requestedIds: batch.length, executedIds: batch, skippedIds: [], reversible: true, undoOfAuditId: req.auditId } as AuditEntry;
    },
  };
  return { deps, calls, undone };
}

describe("tidy jobs", () => {
  it("processes the approved set in ≤50-id batches and completes with moved/skipped counts", async () => {
    const store = new MemStore();
    const { deps, calls } = fakeDeps({ skip: (id) => id === "m7" || id === "m60" });
    const job = await startJob(store, envWith(ids(120)), "acc");
    assert.equal(job.approved, 120);
    const outcomes: string[] = [];
    for (let i = 0; i < 10; i++) outcomes.push(await stepJob(store, ctx, envWith([]), job.jobId, deps));
    assert.deepEqual(outcomes.slice(0, 4), ["advanced", "advanced", "advanced", "complete"]);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => c.ids.length <= JOB_BATCH));
    const done = (await store.getJob(job.jobId))!;
    assert.equal(done.status, "complete"); assert.equal(done.moved, 118); assert.equal(done.skipped, 2); assert.equal(done.failed, 0);
    // Holds are split: the uncertain one is a Review matter, the protected one is simply left alone.
    assert.equal(done.review, 1);
    const reasons = store.items.get(job.jobId)!.filter((i) => i.state === "skipped").map((i) => i.reason);
    assert.ok(reasons.some((r) => r?.startsWith("review: Uncertain")));
    assert.ok(reasons.some((r) => r?.startsWith("held: Protected")));
  });

  it("startJob snapshots only what the engine rates HIGH — a protected-sector promo or a current notice is never approved", async () => {
    const store = new MemStore();
    const held = [
      { id: "ryanair", threadId: "t-r", inInbox: true, category: "promo", receivedAt: new Date(2026, 0, 2).toISOString(), fromEmail: "offers@ryanair.com", fromName: "Ryanair", subject: "Seat sale — fly for €19.99", hasListUnsubscribe: true, isFromNoReply: false, unread: false, sentByMe: false, labelIds: [] },
      { id: "notice", threadId: "t-n", inInbox: true, category: "newsletter", receivedAt: new Date().toISOString(), fromEmail: "news@brand9.example", fromName: "Brand 9", subject: "Changes to your plan", hasListUnsubscribe: true, isFromNoReply: false, unread: true, sentByMe: false, labelIds: [] },
    ];
    const job = await startJob(store, envWith(ids(3), held), "acc");
    assert.equal(job.approved, 3);
    assert.deepEqual(store.items.get(job.jobId)!.map((i) => i.messageId).sort(), ["m0", "m1", "m2"]);
  });

  it("a batch Gmail refuses is retried ONCE at the end of the clean-up and then succeeds — no second click", async () => {
    const store = new MemStore();
    const { deps, calls } = fakeDeps({ fail: (call) => call === 1 });
    const job = await startJob(store, envWith(ids(75)), "acc");
    const outcomes: string[] = [];
    let o = ""; while ((o = await stepJob(store, ctx, envWith([]), job.jobId, deps)) !== "complete") outcomes.push(o);
    assert.deepEqual(outcomes, ["advanced", "advanced", "retry", "advanced"]);
    assert.equal(calls.length, 3);
    const j = (await store.getJob(job.jobId))!;
    assert.equal(j.failed, 0); assert.equal(j.moved, 75); assert.equal(j.status, "complete");
  });

  it("a batch Gmail refuses twice stays failed (one retry, never a loop) and the job still completes", async () => {
    const store = new MemStore();
    const { deps, calls } = fakeDeps({ fail: (call) => call === 1 || call === 3 });
    const job = await startJob(store, envWith(ids(75)), "acc");
    let o = ""; while ((o = await stepJob(store, ctx, envWith([]), job.jobId, deps)) !== "complete") { /* drain */ }
    assert.equal(calls.length, 3);
    const j = (await store.getJob(job.jobId))!;
    assert.equal(j.failed, 50); assert.equal(j.moved, 25); assert.equal(j.status, "complete");
  });

  it("ONE clean-up request exhausts a large historical set across bounded internal batches; progress is exact throughout", async () => {
    const store = new MemStore();
    const { deps, calls } = fakeDeps({ skip: (id) => /m(1|3)7$/.test(id) });
    const job = await startJob(store, envWith(ids(1864)), "acc");
    assert.equal(job.approved, 1864);
    let steps = 0; let o = "";
    while ((o = await stepJob(store, ctx, envWith([]), job.jobId, deps)) !== "complete") {
      steps++;
      const j = (await store.getJob(job.jobId))!;
      assert.equal(j.moved + j.skipped + j.failed, Math.min(1864, steps * JOB_BATCH), "handled = archived + protected + failed, batch by batch");
      assert.equal(j.status, "running");
    }
    assert.equal(calls.length, Math.ceil(1864 / JOB_BATCH));
    assert.ok(calls.every((c) => c.ids.length <= JOB_BATCH));
    const done = (await store.getJob(job.jobId))!;
    assert.equal(done.status, "complete");
    assert.equal(done.moved + done.skipped + done.failed, 1864);
    assert.equal(done.failed, 0);
    // No second job was needed — a second start now finds nothing active and would only pick up NEW mail.
    assert.equal(await store.activeJob(), null);
  });

  it("continuous Tidy snapshots only HIGH safe noise among the NEW ids; uncertain, protected and consequential arrivals stay untouched", async () => {
    const store = new MemStore();
    const arrivals = [
      { id: "new-promo", threadId: "t-p", inInbox: true, category: "promo", receivedAt: new Date().toISOString(), fromEmail: "news@brand.example", fromName: "Brand", subject: "Weekend sale — 20% off everything", hasListUnsubscribe: true, isFromNoReply: false, unread: true, sentByMe: false, labelIds: [] },
      { id: "new-uncertain", threadId: "t-u", inInbox: true, category: "newsletter", receivedAt: new Date().toISOString(), fromEmail: "maria@smallfirm.example", fromName: "Maria Lopez", subject: "Following up", hasListUnsubscribe: false, isFromNoReply: false, unread: true, sentByMe: false, labelIds: [] },
      { id: "new-renewal", threadId: "t-r", inInbox: true, category: "commercial", receivedAt: new Date().toISOString(), fromEmail: "billing@lingotrail.example", fromName: "Lingotrail", subject: "Your subscription renews in 3 days", hasListUnsubscribe: false, isFromNoReply: true, unread: true, sentByMe: false, labelIds: [] },
      { id: "new-bank", threadId: "t-b", inInbox: true, category: "promo", receivedAt: new Date().toISOString(), fromEmail: "news@revolut.com", fromName: "Revolut", subject: "New deal on premium", hasListUnsubscribe: true, isFromNoReply: false, unread: true, sentByMe: false, labelIds: [] },
      { id: "new-otp", threadId: "t-o", inInbox: true, category: "notification", receivedAt: new Date().toISOString(), fromEmail: "no-reply@accounts.example", fromName: "", subject: "Your verification code", hasListUnsubscribe: false, isFromNoReply: true, unread: true, sentByMe: false, labelIds: [] },
    ];
    const env = envWith(ids(2), arrivals); // m0/m1 are older eligible mail that was NOT newly indexed
    const job = await startContinuousJob(store, env, "acc", arrivals.map((a) => a.id));
    assert.ok(job);
    assert.deepEqual(store.items.get(job!.jobId)!.map((i) => i.messageId), ["new-promo"]);
    // Nothing new → no job; an active job → no second job (the next sync catches up).
    assert.equal(await startContinuousJob(new MemStore(), env, "acc", []), null);
    assert.equal(await startContinuousJob(store, env, "acc", ["new-promo"]), null);
  });

  it("only one active job per account; a second start returns the running one", async () => {
    const store = new MemStore();
    const a = await startJob(store, envWith(ids(3)), "acc");
    const b = await startJob(store, envWith(ids(3)), "acc");
    assert.equal(a.jobId, b.jobId);
    await assert.rejects(startJob(new MemStore(), envWith([]), "acc"), /Nothing safe/);
  });

  it("undo walks executed batches in reverse through undoTidyBatch and ends undone", async () => {
    const store = new MemStore();
    const { deps, undone } = fakeDeps({ store });
    const job = await startJob(store, envWith(ids(120)), "acc");
    while ((await stepJob(store, ctx, envWith([]), job.jobId, deps)) !== "complete") { /* drain */ }
    assert.equal(await stepUndo(store, ctx, envWith([]), job.jobId, deps), "idle"); // not undoing yet
    await requestUndo(store, job.jobId);
    while ((await stepUndo(store, ctx, envWith([]), job.jobId, deps)) !== "complete") { /* drain */ }
    assert.deepEqual(undone, ["a3", "a2", "a1"]);
    const j = (await store.getJob(job.jobId))!;
    assert.equal(j.status, "undone"); assert.equal(j.restored, 120); assert.equal(j.moved, 120);
  });

  it("an undo batch Gmail refuses stays unrestored (failed), and Undo again retries only those", async () => {
    const store = new MemStore();
    let firstPass = true;
    const { deps, undone } = fakeDeps({ store, failUndo: (a) => firstPass && a === "a2" });
    const job = await startJob(store, envWith(ids(120)), "acc");
    while ((await stepJob(store, ctx, envWith([]), job.jobId, deps)) !== "complete") { /* drain */ }
    await requestUndo(store, job.jobId);
    const outcomes: string[] = [];
    let o = "";
    while ((o = await stepUndo(store, ctx, envWith([]), job.jobId, deps)) !== "complete") outcomes.push(o);
    assert.equal(outcomes.filter((x) => x === "retry").length, 1, "exactly one parked retry for the failing batch");
    let j = (await store.getJob(job.jobId))!;
    assert.equal(j.status, "undone"); assert.equal(j.restored, 70); assert.equal(j.failed, 50); assert.equal(j.moved, 120);
    firstPass = false;
    await requestUndo(store, job.jobId); // Undo again
    while ((await stepUndo(store, ctx, envWith([]), job.jobId, deps)) !== "complete") { /* drain */ }
    j = (await store.getJob(job.jobId))!;
    assert.equal(j.restored, 120); assert.equal(j.failed, 0); assert.equal(j.status, "undone");
    assert.deepEqual(undone.filter((a) => a === "a2"), ["a2", "a2", "a2"]); // first try, parked retry, Undo again
  });

  it("a transient undo failure is retried once by the pump and then succeeds without user action", async () => {
    const store = new MemStore();
    let failures = 0;
    const { deps, undone } = fakeDeps({ store, failUndo: (a) => a === "a3" && failures++ === 0 });
    const job = await startJob(store, envWith(ids(120)), "acc");
    while ((await stepJob(store, ctx, envWith([]), job.jobId, deps)) !== "complete") { /* drain */ }
    await requestUndo(store, job.jobId);
    const outcomes: string[] = [];
    let o = "";
    while ((o = await stepUndo(store, ctx, envWith([]), job.jobId, deps)) !== "complete") outcomes.push(o);
    assert.deepEqual(outcomes, ["retry", "advanced", "advanced", "advanced"]);
    assert.deepEqual(undone, ["a3", "a3", "a2", "a1"]);
    const j = (await store.getJob(job.jobId))!;
    assert.equal(j.status, "undone"); assert.equal(j.restored, 120); assert.equal(j.failed, 0);
  });
});

describe("tidy jobs fail closed", () => {
  it("a Gmail failure during a batch moves nothing: the items are recorded failed, no id is reported moved, Undo has nothing to restore", async () => {
    const store = new MemStore();
    const { deps, calls } = fakeDeps({ fail: () => true });
    const job = await startJob(store, envWith(ids(5)), "acc");
    await stepJob(store, ctx, envWith(ids(5)), job.jobId, deps);
    const j = (await store.getJob(job.jobId))!;
    assert.equal(j.moved, 0);
    assert.equal(calls.length, 1);
    assert.ok((await store.listItems(job.jobId)).every((i) => i.state === "failed" && !i.auditId));
    assert.equal(await store.nextRestorable(job.jobId), null, "nothing to undo when nothing moved");
  });
  it("the live gate's own holds are skipped, never moved and never retried (stale inbox state, protected, uncertain)", async () => {
    const store = new MemStore();
    const held = new Set(["m1", "m3"]);
    const { deps, calls } = fakeDeps({ skip: (id) => held.has(id) });
    const job = await startJob(store, envWith(ids(4)), "acc");
    while ((await stepJob(store, ctx, envWith(ids(4)), job.jobId, deps)) !== "complete") { /* drain */ }
    const j = (await store.getJob(job.jobId))!;
    assert.equal(j.moved, 2); assert.equal(j.skipped, 2); assert.equal(j.status, "complete");
    assert.equal(calls.flatMap((c) => c.ids).filter((id) => held.has(id)).length, 2, "each held id was offered to the gate exactly once");
  });
  it("held items come back with the stored reason in plain words, sender and subject from the index, never moved ones", async () => {
    const store = new MemStore();
    const held = new Set(["m1", "m3"]);
    const { deps } = fakeDeps({ skip: (id) => held.has(id) });
    const env = envWith(ids(4));
    const job = await startJob(store, env, "acc");
    while ((await stepJob(store, ctx, env, job.jobId, deps)) !== "complete") { /* drain */ }
    const items = await heldItems(store, job.jobId, env.index.getIndexedMessages() as never);
    assert.deepEqual(items.map((i) => i.messageId), ["m1", "m3"], "only the gate's holds, in approval order");
    for (const i of items) { assert.equal(i.kind, "held"); assert.ok(i.reason.length > 0 && !/^(held|review):/.test(i.reason), "plain words, not the stored prefix"); assert.ok(i.sender && i.subject, "joined from the index at read time"); }
    assert.deepEqual(await heldItems(store, "no-such-job", []), []);
    assert.equal(plainHoldReason("review: Uncertain — 2 supporting, 1 opposing → Review"), "Xaviour wasn't sure — waiting in Review");
    assert.equal(plainHoldReason("held: Protected (sector:finance) — never auto-mutates"), "Bank or payment message");
    assert.equal(plainHoldReason("held: already archived (idempotent skip)"), "Already out of the inbox when checked");
  });
  it("picking the job up again (a reload, another tab) returns the same running job and never a second snapshot", async () => {
    const store = new MemStore();
    const env = envWith(ids(3));
    const first = await startJob(store, env, "acc");
    const again = await startJob(store, env, "acc");
    assert.equal(again.jobId, first.jobId);
    assert.equal(store.jobs.size, 1);
    assert.equal((await store.activeJob())?.jobId, first.jobId, "status polling after a reload finds the running job");
  });
});

// Approved selection (2026-10-31): exactly the approved ids, notifications included, protected/uncertain/missing refused.
describe("tidy approved selection", () => {
  const days = (d: number) => new Date(Date.now() - d * 864e5).toISOString();
  const base = { inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: true, isFromNoReply: true, fromName: "Sender" };
  const alerts = Array.from({ length: 6 }, (_, i) => ({ ...base, id: `aa0${i}aa0${i}`, threadId: `t${i}`, fromEmail: "info@jobs.jobs.example", subject: "1 new IT Help Desk Technician jobs in Dublin", category: "notification", labelIds: ["CATEGORY_UPDATES"], receivedAt: days(20 + i) }));
  const payment = { ...base, id: "bb00bb00", threadId: "tp", fromEmail: "hello@mail.streamly.example", subject: "We couldn’t process your renewal payment", category: "promo", labelIds: ["CATEGORY_PROMOTIONS"], receivedAt: days(30) };
  const person = { ...base, id: "cc00cc00", threadId: "tc", fromEmail: "maria@smallfirm.example", fromName: "Maria Lopez", subject: "Following up", hasListUnsubscribe: false, isFromNoReply: false, category: "newsletter", labelIds: [], receivedAt: days(10) };
  const archived = { ...alerts[0]!, id: "dd00dd00", threadId: "td", inInbox: false };
  const env = () => ({ audit: { flush: async () => true }, index: { getIndexedMessages: () => [...alerts, payment, person, archived] } }) as unknown as PipelineEnv;

  it("takes exactly the approved eligible ids — high-confidence notifications included — and refuses the rest with reasons", async () => {
    const store = new MemStore();
    const chosen = [alerts[0]!.id, alerts[1]!.id, payment.id, person.id, archived.id, "ee00ee00"];
    const { job, rejected } = await startSelectedJob(store, env(), "acc", chosen);
    assert.deepEqual((await store.listItems(job.jobId)).map((i) => i.messageId), [alerts[0]!.id, alerts[1]!.id], "nothing added, nothing protected");
    assert.equal(job.origin, "manual");
    const why = Object.fromEntries(rejected.map((r) => [r.id, r.reason]));
    assert.match(why[payment.id]!, /^held: Actionable/, "a payment failure filed under Promotions never enters");
    assert.match(why[person.id]!, /^(held|review): /, "a person's message never enters (held as a conversation, or uncertain → Review)");
    assert.equal(why[archived.id], "not in the inbox");
    assert.equal(why["ee00ee00"], "not in the mailbox index");
  });

  it("refuses an empty, oversized or malformed selection, and never starts beside a running job", async () => {
    await assert.rejects(startSelectedJob(new MemStore(), env(), "acc", []), /between 1 and 50/);
    await assert.rejects(startSelectedJob(new MemStore(), env(), "acc", Array.from({ length: MAX_SELECTION + 1 }, (_, i) => `ab${String(i).padStart(6, "0")}`)), /between 1 and 50/);
    await assert.rejects(startSelectedJob(new MemStore(), env(), "acc", ["not-an-id"]), /Invalid message id/);
    await assert.rejects(startSelectedJob(new MemStore(), env(), "acc", [payment.id]), /None of the selected/);
    const store = new MemStore(); await startJob(store, envWith(ids(3)), "acc");
    await assert.rejects(startSelectedJob(store, env(), "acc", [alerts[0]!.id]), /already running/);
  });

  it("runs through the unchanged path: the live gate's holds are skipped, moves are audited, Undo restores them", async () => {
    const store = new MemStore();
    const chosen = alerts.map((a) => a.id);
    const { job } = await startSelectedJob(store, env(), "acc", chosen);
    const { deps, calls, undone } = fakeDeps({ skip: (id) => id === alerts[5]!.id }); // the live gate holds one at execution time
    while ((await stepJob(store, ctx, env(), job.jobId, deps)) !== "complete") { /* one batch */ }
    assert.deepEqual(calls.map((c) => c.ids), [chosen], "one batch, exactly the approved ids");
    const done = (await store.getJob(job.jobId))!;
    assert.deepEqual([done.moved, done.skipped, done.status], [5, 1, "complete"]);
    await requestUndo(store, job.jobId);
    while ((await stepUndo(store, ctx, env(), job.jobId, deps)) !== "idle" && (await store.getJob(job.jobId))!.status === "undoing") { /* restore */ }
    assert.equal((await store.getJob(job.jobId))!.status, "undone");
    assert.deepEqual(undone, ["a1"]);
  });
});

// Reference selection + concurrent start (2026-10-31): records go to the Reference lane through the same job; a second
// start while one runs is a 409 TidySelectionError, never a generic 500.
describe("tidy approved selection — Reference lane and refusals", () => {
  const days = (d: number) => new Date(Date.now() - d * 864e5).toISOString();
  const base = { inInbox: true, unread: false, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: true, fromName: "Shop", labelIds: ["CATEGORY_UPDATES"] };
  const receipts = Array.from({ length: 5 }, (_, i) => ({ ...base, id: `ab0${i}ab0${i}`, threadId: `r${i}`, fromEmail: "receipts@coffeeshop.example", subject: `Receipt for your purchase — order #4821${i}`, category: "notification", receivedAt: days(10 + i) }));
  const failed = { ...base, id: "bc00bc00", threadId: "rf", fromEmail: "billing@streamly.example", subject: "We couldn’t process your renewal payment", category: "notification", receivedAt: days(12) };
  const person = { ...base, id: "cd00cd00", threadId: "rp", fromEmail: "maria@smallfirm.example", fromName: "Maria Lopez", subject: "Invoice 118 for the logo work", isFromNoReply: false, category: "human", labelIds: ["CATEGORY_PERSONAL"], receivedAt: days(9) };
  const env = () => ({ audit: { flush: async () => true }, index: { getIndexedMessages: () => [...receipts, failed, person] } }) as unknown as PipelineEnv;

  it("files settled receipts under the Reference lane and refuses a payment failure and a person's invoice", async () => {
    const store = new MemStore();
    const { job, rejected } = await startSelectedJob(store, env(), "acc", [...receipts.map((r) => r.id), failed.id, person.id], "reference");
    assert.equal(job.lane, "reference");
    assert.deepEqual((await store.listItems(job.jobId)).map((i) => i.messageId), receipts.map((r) => r.id));
    assert.deepEqual(rejected.map((r) => r.id).sort(), [failed.id, person.id].sort());
    const lanes: string[] = [];
    const { deps } = fakeDeps();
    const spy: StepDeps = { ...deps, lane: async (c, e, req) => { lanes.push(req.lane); return deps.lane(c, e, req); } };
    while ((await stepJob(store, ctx, env(), job.jobId, spy)) !== "complete") { /* one batch */ }
    assert.deepEqual(lanes, ["reference"], "the batch runs through the Reference lane (archive + Xaviour/Reference) with its live gate");
  });

  it("the default lane is still safe noise: the same receipts are not noise and are refused there", async () => {
    await assert.rejects(startSelectedJob(new MemStore(), env(), "acc", receipts.map((r) => r.id)), (e: unknown) => e instanceof TidySelectionError && e.status === 400 && e.code === "nothing_eligible");
  });

  it("a second start while a job runs is a 409 'tidy_running', and a malformed selection is a 400", async () => {
    const store = new MemStore();
    await startSelectedJob(store, env(), "acc", [receipts[0]!.id], "reference");
    await assert.rejects(startSelectedJob(store, env(), "acc", [receipts[1]!.id], "reference"), (e: unknown) => e instanceof TidySelectionError && e.status === 409 && e.code === "tidy_running");
    await assert.rejects(startSelectedJob(new MemStore(), env(), "acc", ["nope"]), (e: unknown) => e instanceof TidySelectionError && e.status === 400 && e.code === "invalid_selection");
  });
});
