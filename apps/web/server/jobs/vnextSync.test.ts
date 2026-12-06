/**
 * td78 Living Dock background sync loop (server/jobs/vnextSync.ts) with injected deps: no Postgres, no Gmail.
 * Proves: every enrolled beta account is refreshed once per tick, one at a time, each under its OWN tenant and user;
 * one account's error never stops the others; the tick is capped; the loop is off unless XAVIOUR_VNEXT_BACKGROUND_SYNC=on
 * (and never while ingest is off); it never starts twice nor overlaps a running tick; stop() cancels the next tick.
 */
import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import type { AuthenticatedUser } from "../identity";
import type { BackgroundOutcome } from "../vnext/ingest";
import { startVnextSyncScheduler, stopVnextSyncScheduler, tick, vnextSyncInternals, type EnrolledAccount, type VnextSyncDeps } from "./vnextSync";

const acct = (n: number): EnrolledAccount => ({ tenantId: `t-sync-${n}`, userId: `u-sync-${n}`, googleAccountId: `0000000${n}-0000-4000-8000-000000000000` });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deps(accounts: EnrolledAccount[], outcome: (u: AuthenticatedUser) => BackgroundOutcome | Error, delayMs = 0) {
  const seen: { tenantId: string; userId: string; accountId: string; sessionId: string }[] = [];
  let active = 0, maxActive = 0;
  const d: VnextSyncDeps = {
    enumerate: async () => accounts,
    refresh: async (user, accountId) => {
      active++; maxActive = Math.max(maxActive, active);
      seen.push({ tenantId: user.tenantId, userId: user.userId, accountId, sessionId: user.sessionId });
      try { if (delayMs) await wait(delayMs); const o = outcome(user); if (o instanceof Error) throw o; return o; }
      finally { active--; }
    },
  };
  return { d, seen, maxActive: () => maxActive };
}

afterEach(() => { stopVnextSyncScheduler(); vnextSyncInternals.state.running = false; });

describe("vNext background sync: one tick", () => {
  it("multiple beta accounts: each refreshed once, sequentially, under its own tenant and user; outcomes counted", async () => {
    const accounts = [acct(1), acct(2), acct(3), acct(4)];
    const outcomes: Record<string, BackgroundOutcome> = { "u-sync-1": "unchanged", "u-sync-2": "synced", "u-sync-3": "fresh", "u-sync-4": "reconnect" };
    const f = deps(accounts, (u) => outcomes[u.userId]!, 5);
    const r = await tick(f.d);
    assert.deepEqual(f.seen.map((s) => [s.tenantId, s.userId, s.accountId]), accounts.map((a) => [a.tenantId, a.userId, a.googleAccountId]));
    assert.ok(f.seen.every((s) => s.sessionId === "vnext-sync"));
    assert.equal(f.maxActive(), 1, "one account at a time");
    assert.deepEqual([r.accounts, r.unchanged, r.synced, r.fresh, r.reconnect, r.failed], [4, 1, 1, 1, 1, 0]);
  });

  it("one account throwing never stops the others", async () => {
    const f = deps([acct(1), acct(2), acct(3)], (u) => (u.userId === "u-sync-2" ? new Error("db down") : "synced"));
    const r = await tick(f.d);
    assert.equal(f.seen.length, 3);
    assert.deepEqual([r.synced, r.failed], [2, 1]);
  });

  it("a tick reads at most the cap; the next tick continues", async () => {
    const many = Array.from({ length: vnextSyncInternals.MAX_ACCOUNTS_PER_TICK + 5 }, (_, i) => acct(i + 1));
    const f = deps(many, () => "unchanged");
    const r = await tick(f.d);
    assert.equal(r.accounts, vnextSyncInternals.MAX_ACCOUNTS_PER_TICK);
  });
});

describe("vNext background sync: stopping", () => {
  it("stop (SIGTERM) between accounts: the account in hand finishes, no other starts", async () => {
    let stop = false;
    const f = deps([acct(1), acct(2), acct(3)], () => { stop = true; return "synced"; });
    const r = await tick(f.d, () => stop);
    assert.deepEqual([f.seen.length, r.synced], [1, 1]);
  });
});

describe("vNext background sync: the loop", () => {
  it("off unless XAVIOUR_VNEXT_BACKGROUND_SYNC is exactly 'on', and never while ingest is off", () => {
    const f = deps([acct(1)], () => "unchanged");
    for (const env of [{}, { XAVIOUR_VNEXT_BACKGROUND_SYNC: "true" }, { XAVIOUR_VNEXT_BACKGROUND_SYNC: "on", XAVIOUR_VNEXT_INGEST: "off" }]) {
      assert.equal(startVnextSyncScheduler(f.d, env, 10, 1), false, JSON.stringify(env));
    }
  });

  it("runs ticks on its interval, never twice at once, never started twice; stop() ends it", async () => {
    const f = deps([acct(1), acct(2)], () => "unchanged", 15);
    assert.equal(startVnextSyncScheduler(f.d, { XAVIOUR_VNEXT_BACKGROUND_SYNC: "on" }, 5, 1, 0), true);
    assert.equal(startVnextSyncScheduler(f.d, { XAVIOUR_VNEXT_BACKGROUND_SYNC: "on" }, 5, 1, 0), false, "already started");
    await wait(150);
    stopVnextSyncScheduler();
    const n = f.seen.length;
    assert.ok(n >= 4, `several ticks ran (${n} account refreshes)`);
    assert.equal(f.maxActive(), 1, "ticks never overlapped");
    await wait(80);
    assert.ok(f.seen.length - n <= 2, "at most the tick in flight finished after stop()");
  });
});
