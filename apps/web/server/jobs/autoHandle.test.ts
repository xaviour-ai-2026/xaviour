/**
 * Auto Handle scheduler (early-access trigger): enumerates only enrolled accounts, takes the fenced
 * per-account lease before any work and releases it after, skips busy / unusable accounts, never
 * overlaps itself, survives a "restart" (a second process cannot take a live lease), and stops cleanly.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { GoogleAccountContext } from "../google/accountContext";
import { autoHandleInternals, startAutoHandleScheduler, stopAutoHandleScheduler, tick, type AutoHandleDeps, type Enrolled } from "./autoHandle";

const ctxFor = (accountId: string) => ({ account: { id: accountId, email: "a@b.c" } } as unknown as GoogleAccountContext);

function harness(enrolled: Enrolled[], opts: { busy?: Set<string>; noContext?: Set<string>; wrongAccount?: Set<string>; leased?: Set<string>; failRun?: Set<string> } = {}) {
  const log: string[] = [];
  const leases = new Map<string, string>();
  const deps: AutoHandleDeps = {
    enumerate: async () => enrolled,
    context: async (u) => (opts.noContext?.has(u.userId) ? null : ctxFor(opts.wrongAccount?.has(u.userId) ? "other-account" : enrolled.find((e) => e.userId === u.userId)!.googleAccountId)),
    syncInFlight: (u) => opts.busy?.has(u.userId) ?? false,
    claim: async (u, acc) => { if (opts.leased?.has(u.userId) || leases.has(acc)) return null; const t = `lease-${acc}`; leases.set(acc, t); log.push(`claim ${u.userId}`); return t; },
    release: async (u, acc, token) => { if (leases.get(acc) === token) { leases.delete(acc); log.push(`release ${u.userId}`); } },
    run: async (u) => { log.push(`run ${u.userId}`); if (opts.failRun?.has(u.userId)) throw new Error("sync blew up"); },
    reconcile: async (u) => { log.push(`reconcile ${u.userId}`); },
    sleep: async () => {},
    now: () => 0,
  };
  return { deps, log, leases };
}

const two: Enrolled[] = [
  { tenantId: "t1", userId: "u1", googleAccountId: "acc-1" },
  { tenantId: "t2", userId: "u2", googleAccountId: "acc-2" },
];

describe("auto handle scheduler", () => {
  afterEach(() => stopAutoHandleScheduler());

  it("syncs every enrolled account once, under its lease, and releases the lease afterwards", async () => {
    const h = harness(two);
    const r = await tick(h.deps);
    assert.deepEqual([r.enrolled, r.synced, r.failed], [2, 2, 0]);
    assert.deepEqual(h.log, ["claim u1", "run u1", "reconcile u1", "release u1", "claim u2", "run u2", "reconcile u2", "release u2"]);
    assert.equal(h.leases.size, 0, "no lease left behind");
  });

  it("an unchanged mailbox costs one profile read: no reconcile, counted as unchanged, lease still released", async () => {
    const h = harness(two);
    h.deps.run = async (u) => { h.log.push(`run ${u.userId}`); return u.userId === "u1" ? "unchanged" : "synced"; };
    const r = await tick(h.deps);
    assert.deepEqual([r.synced, r.unchanged], [1, 1]);
    assert.deepEqual(h.log, ["claim u1", "run u1", "release u1", "claim u2", "run u2", "reconcile u2", "release u2"]);
  });

  it("fails closed: no usable Google context, or a default account that is not the enrolled one, is skipped without a lease", async () => {
    const h = harness(two, { noContext: new Set(["u1"]), wrongAccount: new Set(["u2"]) });
    const r = await tick(h.deps);
    assert.equal(r.skippedNoContext, 2);
    assert.equal(r.synced, 0);
    assert.deepEqual(h.log, []);
  });

  it("leaves an account alone while an interactive sync is running, and while another process holds its lease", async () => {
    const h = harness(two, { busy: new Set(["u1"]), leased: new Set(["u2"]) });
    const r = await tick(h.deps);
    assert.deepEqual([r.skippedBusy, r.skippedLeased, r.synced], [1, 1, 0]);
  });

  it("a failing sync releases its lease and does not stop the other accounts", async () => {
    const h = harness(two, { failRun: new Set(["u1"]) });
    const r = await tick(h.deps);
    assert.deepEqual([r.synced, r.failed], [1, 1]);
    assert.ok(h.log.includes("release u1") && h.log.includes("run u2"));
    assert.equal(h.leases.size, 0);
  });

  it("concurrency: two processes ticking at once never sync the same account at the same time (the lease decides)", async () => {
    const a = harness(two);
    const inFlight = new Set<string>(); let overlaps = 0;
    const slowRun = (tag: string) => async (u: { userId: string }) => {
      if (inFlight.has(u.userId)) overlaps++;
      inFlight.add(u.userId); a.log.push(`${tag} ${u.userId}`);
      await new Promise((r) => setTimeout(r, 15));
      inFlight.delete(u.userId);
    };
    a.deps.run = slowRun("run-A");
    // Process B shares the SAME lease table (the database) with A.
    const b: AutoHandleDeps = { ...a.deps, run: slowRun("run-B") };
    const [ra, rb] = await Promise.all([tick(a.deps), tick(b)]);
    assert.equal(overlaps, 0, "no account was ever synced by both processes at once");
    assert.ok(ra.skippedLeased + rb.skippedLeased >= 1, "the loser saw the live lease");
    assert.equal(a.leases.size, 0);
  });

  it("the loop never overlaps itself and stops cleanly", async () => {
    let ticks = 0; let resolveFirst: (() => void) | null = null;
    const deps: AutoHandleDeps = { ...harness([]).deps, enumerate: async () => { ticks++; await new Promise<void>((r) => { resolveFirst = r; }); return []; } };
    assert.equal(startAutoHandleScheduler(deps, 5, 1), true);
    assert.equal(startAutoHandleScheduler(deps, 5, 1), false, "second start is a no-op");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ticks, 1, "a slow tick is not overlapped by the next interval");
    assert.equal(autoHandleInternals.state.running, true);
    stopAutoHandleScheduler();
    resolveFirst!();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(autoHandleInternals.state.running, false);
    assert.equal(ticks, 1, "no tick after stop");
  });

  it("is disabled by XAVIOUR_AUTO_HANDLE=off", () => {
    process.env.XAVIOUR_AUTO_HANDLE = "off";
    try { assert.equal(startAutoHandleScheduler(harness([]).deps, 5, 1), false); } finally { delete process.env.XAVIOUR_AUTO_HANDLE; }
  });
});
