/**
 * Circuit-breaker proof with the stub provider — no network, no cost, no disk.
 * Run:  node --test server/ai/adjudicator.test.ts   (Node ≥ 23 strips types)
 * Every test asserts the guarantee the owner asked for, in this order:
 * call limit · token/cost limits · timeout/failure → Review · retry cap ·
 * finite work list · nothing outside the ledger sink is touched.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runAdjudication, type ItemReport } from "./adjudicator";
import { StubAdjudicationProvider, type StubScript } from "./StubAdjudicationProvider";
import { DEFAULT_LIMITS, RunBudget, BudgetExceeded } from "./budget";
import type { PendingDecision } from "../pipeline/pendingDecisions";
import type { AiRecord } from "../pipeline/ledger";

const pending = (n: number, subject = (i: number) => `msg-${i}`): PendingDecision[] =>
  Array.from({ length: n }, (_, i) => ({
    pendingId: `pend-${i}`, messageId: `m${i}`, threadId: `t${i}`, sender: "Some Sender", fromEmail: `noreply@shop${i}.example`,
    subject: subject(i), receivedAt: new Date(Date.now() - 10 * 864e5).toISOString(), lane: "safe_noise", createdAt: new Date().toISOString(),
    decision: { messageId: `m${i}`, proposedLane: "safe_noise", confidence: "uncertain", destination: "review_uncertain", supporting: 2, opposing: 1, summary: "Uncertain",
      semantic: { senderType: "bulk", sector: "commerce", intent: "marketing", relationship: "known", lifecycle: "stale", risk: "normal", ageDays: 10, evidence: [] },
      signals: [{ name: "bulk_sender", weight: 1, detail: "Bulk sender" }, { name: "aged", weight: 1, detail: "10 days old" }, { name: "known_sender", weight: -1, detail: "You have written to shop.example" }] },
  }));

/** Ledger sink for tests — captures records instead of writing .xaviour-cache. */
const sink = () => { const rows: { id: string; action: string; ai: AiRecord }[] = []; return { rows, record: (id: string, action: string, ai: AiRecord) => { rows.push({ id, action, ai }); } }; };
const byOutcome = (items: ItemReport[]) => items.reduce<Record<string, number>>((acc, r) => ((acc[r.outcome] = (acc[r.outcome] ?? 0) + 1), acc), {});

test("work list is finite: only maxMessages considered, the rest never reach the provider", async () => {
  const p = new StubAdjudicationProvider();
  const s = sink();
  const r = await runAdjudication({ provider: p, items: pending(35), record: s.record });
  assert.equal(r.considered, 20);
  assert.equal(r.skippedBeyondCap, 15);
  assert.equal(p.calls.length, 20);
  assert.equal(s.rows.length, 20);
  assert.equal(r.budget.calls, 20);
});

test("call ceiling trips BEFORE the request that would cross it; remaining items go to Review untouched", async () => {
  const p = new StubAdjudicationProvider();
  const r = await runAdjudication({ provider: p, items: pending(10), record: () => {}, limits: { maxCallsPerRun: 4, concurrency: 1 } });
  assert.equal(p.calls.length, 4, "exactly 4 provider calls");
  assert.deepEqual(byOutcome(r.items), { ok: 4, budget: 6 });
  assert.equal(r.budget.tripped, "call ceiling 4");
});

test("input-token ceiling trips before the request; cost ceiling trips before the request", async () => {
  const p = new StubAdjudicationProvider({}, () => "any");
  // input estimate per call ≈ (payload+system)/4 ≈ 250–350 tokens → 3rd call must be refused at 800
  const r1 = await runAdjudication({ provider: p, items: pending(5), record: () => {}, limits: { maxInputTokensPerRun: 800, concurrency: 1 } });
  assert.ok(r1.budget.tripped?.startsWith("input-token ceiling"), r1.budget.tripped ?? "not tripped");
  assert.ok(p.calls.length < 5 && p.calls.length >= 1);
  const calls1 = p.calls.length;
  // Cost: worst-case per call = est_in*3 + 300*15 per Mtok ≈ $0.0055 → ceiling $0.006 allows exactly 1
  const r2 = await runAdjudication({ provider: p, items: pending(5), record: () => {}, limits: { maxCostUsdPerRun: 0.006, concurrency: 1 } });
  assert.equal(p.calls.length - calls1, 1, "exactly one call under a $0.006 ceiling");
  assert.ok(r2.budget.tripped?.startsWith("cost ceiling"), r2.budget.tripped ?? "not tripped");
  assert.deepEqual(byOutcome(r2.items), { ok: 1, budget: 4 });
});

test("settled usage larger than the estimate trips the NEXT reserve (post-hoc guard on real usage)", async () => {
  // Provider reports 100k input tokens for one call (> 40k run ceiling) → no second call may happen.
  const p = new StubAdjudicationProvider({ "msg-0": { kind: "ok", inputTokens: 100_000, outputTokens: 300 } });
  const r = await runAdjudication({ provider: p, items: pending(3), record: () => {}, limits: { concurrency: 1 } });
  assert.equal(p.calls.length, 1);
  assert.deepEqual(byOutcome(r.items), { ok: 1, budget: 2 });
  assert.ok(r.budget.tripped?.startsWith("input-token ceiling"), r.budget.tripped ?? "not tripped");
  assert.equal(r.budget.inputTokens, 100_000);
});

test("per-call timeout → item to Review, NOT retried, run continues", async () => {
  const p = new StubAdjudicationProvider({ "msg-0": { kind: "hang" } });
  const r = await runAdjudication({ provider: p, items: pending(3), record: () => {}, limits: { callTimeoutMs: 50, concurrency: 1 } });
  assert.equal(r.items[0]!.outcome, "timeout");
  assert.equal(r.items[0]!.calls, 1, "a timeout is never retried");
  assert.equal(p.calls.filter((c) => c.messageKey === "msg-0").length, 1);
  assert.deepEqual(byOutcome(r.items), { timeout: 1, ok: 2 });
});

test("run timeout aborts in-flight and marks the rest run_timeout; no further provider calls", async () => {
  const scripts: Record<string, StubScript> = { slow: { kind: "delay_ms", ms: 200 } };
  const slow = new StubAdjudicationProvider(scripts, () => "slow");
  const r = await runAdjudication({ provider: slow, items: pending(6), record: () => {}, limits: { runTimeoutMs: 120, callTimeoutMs: 5_000, concurrency: 2 } });
  assert.ok(slow.calls.length <= 2, `only the first wave was started (got ${slow.calls.length})`);
  assert.equal(byOutcome(r.items).ok ?? 0, 0);
  assert.equal(r.items.filter((i) => i.outcome === "run_timeout").length, 6);
});

test("transient failure: exactly ONE retry, then Review; permanent errors are never retried", async () => {
  const p = new StubAdjudicationProvider({ "msg-0": { kind: "transient_then_ok", failures: 1 }, "msg-1": { kind: "transient_always" }, "msg-2": { kind: "permanent_error" } });
  const r = await runAdjudication({ provider: p, items: pending(3), record: () => {}, limits: { concurrency: 1 } });
  const calls = (k: string) => p.calls.filter((c) => c.messageKey === k).length;
  assert.equal(r.items[0]!.outcome, "retried_ok"); assert.equal(calls("msg-0"), 2);
  assert.equal(r.items[1]!.outcome, "error"); assert.equal(calls("msg-1"), 2, "transient_always: 1 call + 1 retry, then stop");
  assert.equal(r.items[2]!.outcome, "error"); assert.equal(calls("msg-2"), 1, "permanent: no retry");
  assert.equal(r.budget.calls, 5);
});

test("retry cannot escape the run call ceiling (retry is budget-gated too)", async () => {
  const flaky = new StubAdjudicationProvider({ flaky: { kind: "transient_always" } }, () => "flaky");
  const r = await runAdjudication({ provider: flaky, items: pending(3), record: () => {}, limits: { maxCallsPerRun: 3, concurrency: 1 } });
  assert.equal(flaky.calls.length, 3, "3 calls total: item0 (1+retry), item1 (1), then ceiling");
  assert.deepEqual(byOutcome(r.items), { error: 1, budget: 2 });
});

test("malformed output → Review, no second call", async () => {
  const p = new StubAdjudicationProvider({ "msg-0": { kind: "malformed" } });
  const r = await runAdjudication({ provider: p, items: pending(1), record: () => {} });
  assert.equal(r.items[0]!.outcome, "malformed");
  assert.equal(p.calls.length, 1);
});

test("worst case per run = maxMessages × (1 + retries) = 40 calls; the DEFAULT ceiling equals that", async () => {
  assert.equal(DEFAULT_LIMITS.maxCallsPerRun, DEFAULT_LIMITS.maxMessages * (DEFAULT_LIMITS.maxCallsPerMessage + DEFAULT_LIMITS.maxRetriesPerMessage));
  const flaky = new StubAdjudicationProvider({ flaky: { kind: "transient_always" } }, () => "flaky");
  const r = await runAdjudication({ provider: flaky, items: pending(50), record: () => {} });
  assert.equal(flaky.calls.length, 40, "absolute maximum requests in one run");
  assert.equal(r.budget.calls, 40);
});

test("model sees ONLY pseudonymized bounded input: no sender name/email, digits scrubbed, size-capped", async () => {
  const p = new StubAdjudicationProvider();
  const items = pending(1, () => "Order 123456789 from Alexander Hernandez, ref 98765");
  items[0]!.fromEmail = "alexander.real@outlook.com";
  await runAdjudication({ provider: p, items, record: () => {}, limits: { maxInputChars: 600 } });
  const seen = JSON.stringify(p.calls[0]!.input);
  assert.ok(!seen.includes("alexander.real"), "email must not travel");
  assert.ok(!seen.includes("Some Sender"), "display name must not travel");
  assert.ok(!/\d{4,}/.test(seen), "digit runs scrubbed");
  assert.ok(seen.length <= 600);
  assert.equal(p.calls[0]!.input.fromDomain, "outlook.com");
});

test("ledger sink receives one record per considered item with usage + cost + outcome", async () => {
  const p = new StubAdjudicationProvider({ "msg-1": { kind: "malformed" } });
  const s = sink();
  await runAdjudication({ provider: p, items: pending(2), record: s.record });
  assert.equal(s.rows.length, 2);
  const ok = s.rows.find((r) => r.id === "m0")!.ai;
  assert.equal(ok.outcome, "ok"); assert.equal(ok.inputTokens, 400); assert.ok(ok.estCostUsd > 0); assert.equal(ok.recommendation, "unsure"); assert.equal(ok.aiDestination, "review_uncertain");
  assert.equal(s.rows.find((r) => r.id === "m1")!.ai.outcome, "malformed");
  assert.equal(s.rows[0]!.action, "quarantineSafeNoise");
});

test("RunBudget: reserve is a pre-request gate and stays tripped forever", () => {
  const b = new RunBudget({ ...DEFAULT_LIMITS, maxCallsPerRun: 1 }, "stub");
  b.reserve(100);
  assert.throws(() => b.reserve(100), BudgetExceeded);
  assert.throws(() => b.reserve(1), BudgetExceeded, "no reset path");
  assert.equal(b.snapshot().calls, 1);
  b.close();
});
