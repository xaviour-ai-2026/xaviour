/**
 * Both daily limits, everywhere (spendGuard.ts, spendCeiling.ts): closed when a total cannot be read, and a spend row
 * that cannot be written is still counted. No database: the reads and the write are passed in.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { budgetOf, globalBudget, resetGlobalSpend } from "./spendCeiling";
import { keepUnrecorded, recordLegacySpend, resetUnrecordedSpend, saveSpend, spendGate, unrecordedUsd, userCapUsd } from "./spendGuard";

const U = { tenantId: "t-a", userId: "u-a" }, V = { tenantId: "t-a", userId: "u-b" };
const NOW = Date.parse("2026-12-06T10:00:00Z");
const row = (costUsd: number) => ({ modelClass: "strong", modelId: "m", purpose: "ask.answer", inputTokens: 10, outputTokens: 5, costUsd, latencyMs: 1, outcome: "ok" });
const fleet = (spentUsd: number | null, capUsd = 25) => async () => budgetOf(capUsd, spentUsd);
const quiet = async <T>(fn: () => Promise<T>): Promise<{ out: T; lines: string[] }> => {
  const lines: string[] = [], was = console.error; console.error = (m: unknown) => { lines.push(String(m)); };
  try { return { out: await fn(), lines }; } finally { console.error = was; }
};

describe("service-wide ceiling", () => {
  beforeEach(() => { resetGlobalSpend(); resetUnrecordedSpend(); });

  it("an unreadable total closes the ceiling (it used to leave it open)", async () => {
    assert.deepEqual(budgetOf(25, null), { capUsd: 25, spentUsd: null, nearly: true, exhausted: true });
    assert.equal(budgetOf(25, 24.99).exhausted, false);
    assert.equal(budgetOf(25, 25).exhausted, true);
    const { out, lines } = await quiet(() => globalBudget({}, NOW, async () => { throw new Error("database away"); }));
    assert.equal(out.exhausted, true); assert.equal(out.spentUsd, null);
    assert.match(lines.join("\n"), /global spend could not be read/);
    // It opens again by itself once the total can be read (re-read after a minute).
    assert.equal((await globalBudget({}, NOW + 61_000, async () => 1)).exhausted, false);
  });
});

describe("the gate before a model call", () => {
  beforeEach(() => { resetGlobalSpend(); resetUnrecordedSpend(); });

  it("passes under both limits and reports the user's spend", async () => {
    assert.deepEqual(await spendGate(U, { env: {}, now: NOW, global: fleet(3), spentToday: async () => 0.4 }), { ok: true, spentTodayUsd: 0.4 });
  });
  it("refuses at the service ceiling, at the user's cap, and when either total cannot be read", async () => {
    const g = (d: Parameters<typeof spendGate>[1]) => spendGate(U, { env: {}, now: NOW, global: fleet(3), spentToday: async () => 0, ...d });
    assert.deepEqual(await g({ global: fleet(25) }), { ok: false, reason: "global_ceiling" });
    assert.deepEqual(await g({ global: fleet(null) }), { ok: false, reason: "global_unreadable" });
    assert.deepEqual(await g({ spentToday: async () => 1 }), { ok: false, reason: "user_cap" });
    assert.deepEqual(await g({ spentToday: async () => { throw new Error("no row security context"); } }), { ok: false, reason: "user_unreadable" });
    assert.deepEqual(await g({ spentToday: async () => Number.NaN }), { ok: false, reason: "user_unreadable" });
  });
  it("a cap that is not a positive number falls back to 1 USD, never to no cap", () => {
    for (const v of [undefined, "", "abc", "0", "-3"]) assert.equal(userCapUsd({ XAVIOUR_VNEXT_MODEL_DAILY_USD: v }), 1);
    assert.equal(userCapUsd({ XAVIOUR_VNEXT_MODEL_DAILY_USD: "2.5" }), 2.5);
  });
});

describe("recording spend", () => {
  beforeEach(() => { resetGlobalSpend(); resetUnrecordedSpend(); });

  it("a stored row leaves nothing in memory", async () => {
    const seen: unknown[] = [];
    await saveSpend(U, [row(0.2)], async (_u, rows) => { seen.push(...rows); }, NOW);
    assert.equal(seen.length, 1); assert.equal(unrecordedUsd(U, NOW), 0);
  });

  it("a row that cannot be stored is logged, kept against that user only, and closes their gate at the cap", async () => {
    const fail = async () => { throw new Error("insert failed"); };
    const { lines } = await quiet(async () => { await saveSpend(U, [row(0.6)], fail, NOW); await saveSpend(U, [row(0.5)], fail, NOW); });
    assert.equal(lines.length, 2); assert.match(lines[0]!, /SPEND WRITE FAILED/);
    assert.doesNotMatch(lines.join(" "), /u-a|t-a|0\.6/, "no user and no amount in the log line");
    assert.ok(Math.abs(unrecordedUsd(U, NOW) - 1.1) < 1e-9); assert.equal(unrecordedUsd(V, NOW), 0);
    assert.deepEqual(await spendGate(U, { env: {}, now: NOW, global: fleet(0), spentToday: async () => 0 }), { ok: false, reason: "user_cap" });
    assert.equal((await spendGate(V, { env: {}, now: NOW, global: fleet(0), spentToday: async () => 0 })).ok, true);
    // The service-wide total keeps it too, and NOT only until its next read of the database (which will never hold it).
    const near = (a: number | null, b: number) => assert.ok(Math.abs((a ?? -1) - b) < 1e-9, `${a} is not ${b}`);
    near((await globalBudget({}, NOW, async () => 3)).spentUsd, 3 + 1.1);
    near((await globalBudget({}, NOW + 10 * 60_000, async () => 3)).spentUsd, 3 + 1.1);
    // Next day neither tally counts.
    assert.equal(unrecordedUsd(U, NOW + 24 * 3600_000), 0);
    near((await globalBudget({}, NOW + 24 * 3600_000, async () => 0)).spentUsd, 0);
  });

  it("a run that failed after paying keeps its spend against both limits", async () => {
    keepUnrecorded(U, 0.4, NOW); keepUnrecorded(U, 0, NOW); keepUnrecorded(U, Number.NaN, NOW);
    assert.ok(Math.abs(unrecordedUsd(U, NOW) - 0.4) < 1e-9);
    assert.ok(Math.abs(((await globalBudget({}, NOW, async () => 1)).spentUsd ?? 0) - 1.4) < 1e-9);
  });

  it("the older routes' spend becomes a row in the same table; a run that reached no model writes none", async () => {
    const rows: { purpose: string; costUsd: number; modelClass: string; outcome: string }[] = [];
    const write = async (_u: unknown, r: typeof rows) => { rows.push(...r); };
    await recordLegacySpend(U, "legacy.draft", { modelId: "eu.anthropic.claude-sonnet-4-6", inputTokens: 900.4, outputTokens: 200, costUsd: 0.0063, latencyMs: 812 }, write as never);
    await recordLegacySpend(U, "legacy.ask", { modelId: "m", inputTokens: 0, outputTokens: 0, costUsd: 0 }, write as never);
    assert.equal(rows.length, 1);
    assert.deepEqual({ purpose: rows[0]!.purpose, modelClass: rows[0]!.modelClass, outcome: rows[0]!.outcome }, { purpose: "legacy.draft", modelClass: "strong", outcome: "ok" });
    for (const p of ["legacy.adjudicate", "legacy.draft", "legacy.ask", "legacy.ask_expand", "legacy.brief", "legacy.compose"]) assert.match(p, /^[a-z_.]{1,40}$/, "matches the table's check");
  });
});

// Voice (Option A, 6 Dec 2026): no cost is recorded for voice, but it stops when either daily limit is reached.
it("voice is paused exactly when the spend gate refuses, for either limit or an unreadable total", async () => {
  const { voiceSpendPaused } = await import("../voice/usage");
  const who = { tenantId: "t-v", userId: "u-v" };
  const at = (global: () => Promise<any>, spent: number) => (u: typeof who) => spendGate(u, { env: { XAVIOUR_VNEXT_MODEL_DAILY_USD: "1" } as any, global, spentToday: async () => spent });
  const open = async () => ({ spentUsd: 3, exhausted: false, nearly: false }), full = async () => ({ spentUsd: 25, exhausted: true, nearly: true }), blind = async () => ({ spentUsd: null, exhausted: true, nearly: true });
  assert.equal(await voiceSpendPaused(who, at(open, 0.2)), false);
  assert.equal(await voiceSpendPaused(who, at(open, 1)), true);     // the user's own daily cap
  assert.equal(await voiceSpendPaused(who, at(full, 0)), true);     // the service-wide ceiling
  assert.equal(await voiceSpendPaused(who, at(blind, 0)), true);    // total unreadable: closed
  assert.equal(await voiceSpendPaused(who, async () => { throw new Error("store away"); }), true);   // asking failed: closed, not a crash
});
